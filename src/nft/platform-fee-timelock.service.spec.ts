import { BadRequestException, ForbiddenException } from '@nestjs/common';
import {
  PlatformFeeTimelockService,
  PLATFORM_FEE_TIMELOCK_MS,
} from './platform-fee-timelock.service';

describe('PlatformFeeTimelockService (Issue #687)', () => {
  let service: PlatformFeeTimelockService;
  let redisStore: Map<string, string>;

  const mockRedisService = {
    get: jest.fn(),
    setex: jest.fn(),
    del: jest.fn(),
  };

  beforeEach(() => {
    redisStore = new Map();

    mockRedisService.get.mockImplementation(async (key: string) =>
      redisStore.get(key) ?? null,
    );
    mockRedisService.setex.mockImplementation(
      async (_key: string, _ttl: number, value: string) => {
        redisStore.set(_key, value);
      },
    );
    mockRedisService.del.mockImplementation(async (key: string) => {
      redisStore.delete(key);
    });

    service = new PlatformFeeTimelockService(mockRedisService as any);
  });

  afterEach(() => jest.clearAllMocks());

  describe('initiateWithdrawal', () => {
    it('stores timestamp and returns initiatedAt / availableAt', async () => {
      const result = await service.initiateWithdrawal();

      expect(result.initiatedAt).toBeDefined();
      expect(result.availableAt).toBeDefined();
      expect(result.message).toContain('48-hour timelock');

      // availableAt should be ~48 h after initiatedAt
      const diff =
        new Date(result.availableAt).getTime() -
        new Date(result.initiatedAt).getTime();
      expect(diff).toBe(PLATFORM_FEE_TIMELOCK_MS);
    });

    it('throws BadRequestException if a pending withdrawal has not yet elapsed', async () => {
      // Simulate an existing pending initiation 1 hour ago
      const oneHourAgo = Date.now() - 60 * 60 * 1000;
      redisStore.set('platform_fee:withdrawal_initiated_at', String(oneHourAgo));

      await expect(service.initiateWithdrawal()).rejects.toThrow(
        BadRequestException,
      );
    });

    it('allows re-initiation when the previous timelock has already elapsed', async () => {
      // Simulate an existing pending initiation 50 hours ago (already elapsed)
      const fiftyHoursAgo = Date.now() - 50 * 60 * 60 * 1000;
      redisStore.set('platform_fee:withdrawal_initiated_at', String(fiftyHoursAgo));

      // Should succeed (not throw)
      const result = await service.initiateWithdrawal();
      expect(result.initiatedAt).toBeDefined();
    });
  });

  describe('executeWithdrawal', () => {
    it('executes and clears the pending state after 48 h have elapsed', async () => {
      // Simulate a pending initiation 49 hours ago
      const fortyNineHoursAgo = Date.now() - 49 * 60 * 60 * 1000;
      redisStore.set('platform_fee:withdrawal_initiated_at', String(fortyNineHoursAgo));

      const result = await service.executeWithdrawal();

      expect(result.executedAt).toBeDefined();
      expect(result.message).toContain('executed successfully');

      // Pending key should be cleared
      expect(redisStore.has('platform_fee:withdrawal_initiated_at')).toBe(false);
      // Execution timestamp should be stored
      expect(redisStore.has('platform_fee:last_executed_at')).toBe(true);
    });

    it('throws ForbiddenException when timelock has not elapsed', async () => {
      // Only 2 hours have passed
      const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000;
      redisStore.set('platform_fee:withdrawal_initiated_at', String(twoHoursAgo));

      await expect(service.executeWithdrawal()).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('throws BadRequestException when no withdrawal has been initiated', async () => {
      await expect(service.executeWithdrawal()).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  describe('getTimelockStatus', () => {
    it('returns idle status when nothing is pending', async () => {
      const status = await service.getTimelockStatus();

      expect(status.pendingWithdrawal).toBe(false);
      expect(status.initiatedAt).toBeNull();
      expect(status.availableAt).toBeNull();
      expect(status.secondsRemaining).toBe(0);
      expect(status.canExecute).toBe(false);
    });

    it('returns pending status with positive secondsRemaining', async () => {
      const oneHourAgo = Date.now() - 60 * 60 * 1000;
      redisStore.set('platform_fee:withdrawal_initiated_at', String(oneHourAgo));

      const status = await service.getTimelockStatus();

      expect(status.pendingWithdrawal).toBe(true);
      expect(status.canExecute).toBe(false);
      // 48h - 1h = 47h remaining
      expect(status.secondsRemaining).toBeGreaterThan(46 * 60 * 60);
    });

    it('returns canExecute=true when 48 h have elapsed', async () => {
      const fiftyHoursAgo = Date.now() - 50 * 60 * 60 * 1000;
      redisStore.set('platform_fee:withdrawal_initiated_at', String(fiftyHoursAgo));

      const status = await service.getTimelockStatus();

      expect(status.canExecute).toBe(true);
      expect(status.secondsRemaining).toBe(0);
    });

    it('includes lastExecutedAt when a previous withdrawal exists', async () => {
      const executedAt = '2026-07-01T10:00:00.000Z';
      redisStore.set('platform_fee:last_executed_at', executedAt);

      const status = await service.getTimelockStatus();

      expect(status.lastExecutedAt).toBe(executedAt);
    });
  });
});
