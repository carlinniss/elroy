import { describe, expect, it, vi } from 'vitest';
import { redisCommand } from '@/lib/redis-rest';
import { isRankingBot } from '@/lib/ranking-bots';
import { creditChat, getViewerRanks } from '@/lib/viewer-ranks';
import { incrementTriviaWin } from '@/lib/trivia-scores';
import { djStats } from '@/lib/song-community';
import { getBlackjackLeaders } from '@/lib/blackjack';

vi.mock('@/lib/redis-rest', () => ({ hasRedisStorage: () => true, redisCommand: vi.fn(), redisPipeline: vi.fn() }));

describe('leaderboard bot exclusions', () => {
  it('matches exact logins and prevents new scores', async () => {
    expect(isRankingBot('@SerY_Bot')).toBe(true);
    expect(isRankingBot('sery_bot_fan')).toBe(false);
    expect(await creditChat('sery_bot')).toBeUndefined();
    expect(await incrementTriviaWin('Sery_Bot', 'music90s')).toBe(0);
    expect(redisCommand).not.toHaveBeenCalled();
  });

  it('fills all three spots even with old bot scores at the top', async () => {
    const rows = ['sery_bot', '999', 'nightbot', '900', 'alice', '50', 'bob', '30', 'cara', '20'];
    vi.mocked(redisCommand).mockImplementation(async args => {
      if (args[0] === 'ZREVRANGE') return rows.slice(0, 2 * (Number(args[3]) + 1));
      if (args[0] === 'ZUNION') return rows;
      return null;
    });
    const ranks = await getViewerRanks();
    for (const board of [ranks.chat, ranks.regulars, ranks.trivia, await getBlackjackLeaders(3)]) {
      expect(board.map(r => r.username)).toEqual(['alice', 'bob', 'cara']);
    }
    const top = djStats({ djs: { '@sery_bot': { keep: 40, skip: 0 }, '@alice': { keep: 3, skip: 1 } } }, 'bob', true);
    expect(top).toContain('@alice +2');
    expect(top).not.toContain('sery_bot');
  });
});
