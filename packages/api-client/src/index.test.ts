import { describe, expect, it, vi } from 'vitest';
import { ApiError, Doc2UApiClient } from './index';

describe('@doc2u/api-client', () => {
  it('requests a LiveKit join token with custom headers', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          token: 'jwt-token',
          livekit_url: 'ws://127.0.0.1:7880',
          room_name: '33333333-3333-4333-8333-333333333333',
          expires_at: '2026-12-23T12:40:00.000Z',
          initial_tier: 'TIER_2_AUDIO_ONLY',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const client = new Doc2UApiClient({
      baseUrl: 'http://localhost:3000/api/v1',
      getAuthHeaders: () => ({ Authorization: 'Bearer test-token' }),
      fetchImpl: mockFetch,
    });

    const result = await client.getJoinToken('11111111-1111-4111-8111-111111111111');
    expect(result.token).toBe('jwt-token');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('throws typed ApiError on error envelope responses', async () => {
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

    await expect(client.getJoinToken('missing')).rejects.toBeInstanceOf(ApiError);
  });
});
