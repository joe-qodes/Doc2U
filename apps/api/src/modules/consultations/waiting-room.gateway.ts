import { Logger } from '@nestjs/common';
import {
  type OnGatewayConnection,
  type OnGatewayDisconnect,
  WebSocketGateway,
} from '@nestjs/websockets';
import { ClientWsEventSchema, type ServerWsEvent } from '@doc2u/contracts';
import type { WebSocket } from 'ws';

/**
 * Plain WebSocket gateway on /ws (Build Plan p. 5: uses @nestjs/platform-ws, NOT Socket.IO).
 * Strictly carries waiting-room & tier signaling metadata — NEVER clinical content (Report Section 5).
 */
@WebSocketGateway({ path: '/ws' })
export class WaitingRoomGateway implements OnGatewayConnection, OnGatewayDisconnect {
  private readonly logger = new Logger(WaitingRoomGateway.name);
  private readonly rooms = new Map<string, Set<WebSocket>>();
  private readonly readyClients = new Map<string, Set<WebSocket>>();

  handleConnection(client: WebSocket): void {
    client.on('message', (raw) => {
      this.handleRawMessage(client, raw.toString('utf8'));
    });
  }

  handleDisconnect(client: WebSocket): void {
    for (const [consultationId, subscribers] of this.rooms.entries()) {
      const wasMember = subscribers.delete(client);
      const ready = this.readyClients.get(consultationId);
      const wasReady = ready ? ready.delete(client) : false;
      if (wasMember || wasReady) {
        this.broadcastState(consultationId);
      }
      if (subscribers.size === 0) {
        this.rooms.delete(consultationId);
        this.readyClients.delete(consultationId);
      }
    }
  }

  private handleRawMessage(client: WebSocket, rawText: string): void {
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
    switch (event.type) {
      case 'consultation.subscribe': {
        this.addToRoom(event.consultation_id, client);
        this.broadcastState(event.consultation_id);
        break;
      }
      case 'consultation.ready': {
        this.addToRoom(event.consultation_id, client);
        const ready = this.readyClients.get(event.consultation_id) ?? new Set<WebSocket>();
        ready.add(client);
        this.readyClients.set(event.consultation_id, ready);
        this.broadcastState(event.consultation_id);
        break;
      }
      case 'consultation.tier': {
        this.broadcast(event.consultation_id, {
          type: 'consultation.tier',
          consultation_id: event.consultation_id,
          tier: event.tier,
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

  private broadcastState(consultationId: string): void {
    const readyCount = this.readyClients.get(consultationId)?.size ?? 0;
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
