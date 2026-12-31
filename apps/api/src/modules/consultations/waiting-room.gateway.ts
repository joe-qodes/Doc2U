import type { IncomingMessage } from 'node:http';
import {
  ConflictException,
  ForbiddenException,
  Inject,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  type OnGatewayConnection,
  type OnGatewayDisconnect,
  WebSocketGateway,
} from '@nestjs/websockets';
import { ClientWsEventSchema, type ServerWsEvent } from '@doc2u/contracts';
import type { WebSocket } from 'ws';
import type { AuthActor } from '../../common/auth-context';
import { resolveActorFromUpgradeRequest } from '../../common/dev-auth.guard';
import { ConsultationsService } from './consultations.service';

const MAX_WS_PAYLOAD_BYTES = 4096;

/**
 * Plain WebSocket gateway on /ws (Build Plan p. 5: uses @nestjs/platform-ws, NOT Socket.IO).
 * Strictly carries waiting-room & tier signaling metadata — NEVER clinical content (Report Section 5).
 */
@WebSocketGateway({ path: '/ws' })
export class WaitingRoomGateway implements OnGatewayConnection, OnGatewayDisconnect {
  private readonly logger = new Logger(WaitingRoomGateway.name);
  private readonly socketActors = new WeakMap<WebSocket, AuthActor>();
  private readonly rooms = new Map<string, Set<WebSocket>>();
  private readonly readyClients = new Map<string, Set<WebSocket>>();
  private readonly endedConsultations = new Set<string>();

  constructor(
    @Inject(ConsultationsService)
    private readonly consultationsService: ConsultationsService,
  ) {}

  handleConnection(client: WebSocket, request?: IncomingMessage): void {
    // Listen at once and let each message wait for sign-in, so early messages are not lost.
    const signedIn = resolveActorFromUpgradeRequest(request).then(
      (actor) => {
        this.socketActors.set(client, actor);
        return true;
      },
      () => {
        this.send(client, {
          type: 'error',
          code: 'UNAUTHORIZED',
          message: 'Authentication required',
        });
        client.close(1008, 'Unauthorized');
        return false;
      },
    );

    client.on('message', (raw) => {
      const byteLen = Buffer.isBuffer(raw)
        ? raw.byteLength
        : Array.isArray(raw)
          ? raw.reduce((sum, b) => sum + b.byteLength, 0)
          : raw.byteLength;

      if (byteLen > MAX_WS_PAYLOAD_BYTES) {
        this.send(client, {
          type: 'error',
          code: 'PAYLOAD_TOO_LARGE',
          message: 'WebSocket frame exceeds 4 KB limit',
        });
        return;
      }

      const text = Buffer.isBuffer(raw)
        ? raw.toString('utf8')
        : Array.isArray(raw)
          ? Buffer.concat(raw).toString('utf8')
          : Buffer.from(raw).toString('utf8');

      void signedIn.then((ok) => (ok ? this.handleRawMessage(client, text) : undefined));
    });
  }

  handleDisconnect(client: WebSocket): void {
    for (const [consultationId, subscribers] of this.rooms.entries()) {
      const wasMember = subscribers.delete(client);
      const ready = this.readyClients.get(consultationId);
      const wasReady = ready ? ready.delete(client) : false;

      if (subscribers.size === 0) {
        this.rooms.delete(consultationId);
        this.readyClients.delete(consultationId);
      } else if (wasMember || wasReady) {
        this.broadcastState(consultationId);
      }
    }
  }

  private async handleRawMessage(client: WebSocket, rawText: string): Promise<void> {
    const actor = this.socketActors.get(client);
    if (!actor) {
      this.send(client, {
        type: 'error',
        code: 'UNAUTHORIZED',
        message: 'Authentication required',
      });
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      this.send(client, {
        type: 'error',
        code: 'VALIDATION_ERROR',
        message: 'Invalid JSON message',
      });
      return;
    }

    const parsed = ClientWsEventSchema.safeParse(parsedJson);
    if (!parsed.success) {
      this.send(client, {
        type: 'error',
        code: 'VALIDATION_ERROR',
        message: 'Unsupported WebSocket event payload',
      });
      return;
    }

    const event = parsed.data;

    // Enforce RBAC, device revocation (TM-10), and non-disclosing hospital tenancy (QA-04)
    let consultationStatus: string;
    try {
      const consultation = await this.consultationsService.getConsultationForActor(
        actor,
        event.consultation_id,
      );
      consultationStatus = consultation.status;
      if (consultationStatus === 'ENDED') {
        this.endedConsultations.add(event.consultation_id);
      }
    } catch (err) {
      if (err instanceof ForbiddenException) {
        this.send(client, {
          type: 'error',
          code: 'FORBIDDEN',
          message: 'Not permitted to access consultation room',
        });
        return;
      }
      if (err instanceof NotFoundException) {
        this.send(client, {
          type: 'error',
          code: 'NOT_FOUND',
          message: 'Consultation not found',
        });
        return;
      }
      this.send(client, {
        type: 'error',
        code: 'INTERNAL_ERROR',
        message: 'Failed to verify consultation access',
      });
      return;
    }

    const isEnded =
      consultationStatus === 'ENDED' || this.endedConsultations.has(event.consultation_id);

    switch (event.type) {
      case 'consultation.subscribe': {
        this.addToRoom(event.consultation_id, client);
        if (isEnded) {
          this.send(client, {
            type: 'consultation.state',
            consultation_id: event.consultation_id,
            status: 'ENDED',
            ready_participant_count: 0,
          });
        } else {
          this.broadcastState(event.consultation_id);
        }
        break;
      }
      case 'consultation.ready': {
        this.addToRoom(event.consultation_id, client);
        if (isEnded) {
          this.send(client, {
            type: 'consultation.state',
            consultation_id: event.consultation_id,
            status: 'ENDED',
            ready_participant_count: 0,
          });
          return;
        }
        const ready = this.readyClients.get(event.consultation_id) ?? new Set<WebSocket>();
        ready.add(client);
        this.readyClients.set(event.consultation_id, ready);
        this.broadcastState(event.consultation_id);
        break;
      }
      case 'consultation.tier': {
        const subscribers = this.rooms.get(event.consultation_id);
        if (!subscribers || !subscribers.has(client)) {
          this.send(client, {
            type: 'error',
            code: 'FORBIDDEN',
            message: 'Must subscribe to consultation before updating tier',
          });
          return;
        }
        if (isEnded) {
          this.send(client, {
            type: 'error',
            code: 'INVALID_STATE',
            message: 'Consultation has already ended',
          });
          return;
        }
        try {
          await this.consultationsService.updateTier(actor, event.consultation_id, event.tier);
        } catch (err) {
          if (err instanceof ConflictException) {
            this.endedConsultations.add(event.consultation_id);
            this.send(client, {
              type: 'error',
              code: 'INVALID_STATE',
              message: 'Consultation has already ended',
            });
            return;
          }
          throw err;
        }
        this.broadcast(event.consultation_id, {
          type: 'consultation.tier',
          consultation_id: event.consultation_id,
          tier: event.tier,
        });
        break;
      }
      case 'consultation.end': {
        const subscribers = this.rooms.get(event.consultation_id);
        if (!subscribers || !subscribers.has(client)) {
          this.send(client, {
            type: 'error',
            code: 'FORBIDDEN',
            message: 'Must subscribe to consultation before ending it',
          });
          return;
        }
        await this.consultationsService.endConsultation(actor, event.consultation_id);
        this.endedConsultations.add(event.consultation_id);
        this.readyClients.delete(event.consultation_id);
        this.broadcast(event.consultation_id, {
          type: 'consultation.state',
          consultation_id: event.consultation_id,
          status: 'ENDED',
          ready_participant_count: 0,
        });
        break;
      }
    }
  }

  private addToRoom(consultationId: string, client: WebSocket): void {
    const subscribers = this.rooms.get(consultationId) ?? new Set<WebSocket>();
    subscribers.add(client);
    this.rooms.set(consultationId, subscribers);
  }

  notifyMessageDelivered(consultationId: string, messageId: string, clientMessageId: string): void {
    this.broadcast(consultationId, {
      type: 'message.delivered',
      consultation_id: consultationId,
      message_id: messageId,
      client_message_id: clientMessageId,
    });
  }

  private countDistinctReadyUsers(consultationId: string): number {
    const readySockets = this.readyClients.get(consultationId);
    if (!readySockets) return 0;
    const distinctUsers = new Set<string>();
    for (const sock of readySockets) {
      const actor = this.socketActors.get(sock);
      if (actor) {
        distinctUsers.add(actor.userId);
      }
    }
    return distinctUsers.size;
  }

  private broadcastState(consultationId: string): void {
    if (this.endedConsultations.has(consultationId)) {
      this.broadcast(consultationId, {
        type: 'consultation.state',
        consultation_id: consultationId,
        status: 'ENDED',
        ready_participant_count: 0,
      });
      return;
    }
    const readyCount = this.countDistinctReadyUsers(consultationId);
    const status = readyCount >= 2 ? 'IN_PROGRESS' : 'WAITING';
    this.broadcast(consultationId, {
      type: 'consultation.state',
      consultation_id: consultationId,
      status,
      ready_participant_count: readyCount,
    });
  }

  private broadcast(consultationId: string, event: ServerWsEvent): void {
    const subscribers = this.rooms.get(consultationId);
    if (!subscribers) return;
    for (const peer of subscribers) {
      this.send(peer, event);
    }
  }

  private send(client: WebSocket, event: ServerWsEvent): void {
    if (client.readyState === client.OPEN) {
      client.send(JSON.stringify(event));
    } else {
      this.logger.debug('Skipped send to closed WebSocket client');
    }
  }
}
