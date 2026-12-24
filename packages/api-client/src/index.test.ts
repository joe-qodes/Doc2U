import { describe, expect, it, vi } from 'vitest';
import { ApiError, Doc2UApiClient } from './index';

describe('@doc2u/api-client', () => {
  it('normalizes trailing slashes and passes auth + Idempotency-Key headers', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: '11111111-1111-4111-8111-111111111111',
          consultation_id: '22222222-2222-4222-8222-222222222222',
          sender_id: '33333333-3333-4333-8333-333333333333',
          client_message_id: '44444444-4444-4444-8444-444444444444',
          body: 'Test fallback message',
          created_at: '2026-12-24T13:00:00.000Z',
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const client = new Doc2UApiClient({
      baseUrl: 'http://localhost:3000/api/v1///',
      getAuthHeaders: () => ({ Authorization: 'Bearer test-token' }),
      fetchImpl: mockFetch,
    });

    const msg = await client.sendMessage('22222222-2222-4222-8222-222222222222', {
      client_message_id: '44444444-4444-4444-8444-444444444444',
      body: 'Test fallback message',
    });

    expect(msg.body).toBe('Test fallback message');
    expect(mockFetch).toHaveBeenCalledWith(
      'http://localhost:3000/api/v1/consultations/22222222-2222-4222-8222-222222222222/messages',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer test-token',
          'Idempotency-Key': '44444444-4444-4444-8444-444444444444',
        }),
      }),
    );
  });

  it('throws typed ApiError on structured error envelope responses', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          code: 'NOT_FOUND',
          message: 'Consultation not found',
          request_id: 'req-404',
        }),
        { status: 404, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const client = new Doc2UApiClient({
      baseUrl: 'http://localhost:3000/api/v1',
      fetchImpl: mockFetch,
    });

    await expect(client.getJoinToken('missing')).rejects.toMatchObject({
      status: 404,
      envelope: { code: 'NOT_FOUND', request_id: 'req-404' },
    });
  });

  it('handles non-JSON 502 gateway errors and offline network rejections cleanly', async () => {
    const html502Fetch = vi
      .fn()
      .mockResolvedValue(new Response('<html>502 Bad Gateway</html>', { status: 502 }));

    const client502 = new Doc2UApiClient({
      baseUrl: 'http://localhost:3000/api/v1',
      fetchImpl: html502Fetch,
    });

    await expect(client502.getJoinToken('id')).rejects.toMatchObject({
      status: 502,
      envelope: { code: 'INTERNAL_ERROR', message: 'HTTP 502' },
    });

    const offlineFetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    const offlineClient = new Doc2UApiClient({
      baseUrl: 'http://localhost:3000/api/v1',
      fetchImpl: offlineFetch,
    });

    await expect(offlineClient.getJoinToken('id')).rejects.toBeInstanceOf(ApiError);
    await expect(offlineClient.getJoinToken('id')).rejects.toMatchObject({
      status: 0,
      envelope: { request_id: 'offline' },
    });
  });
});
