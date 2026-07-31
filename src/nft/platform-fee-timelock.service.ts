import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { RedisService } from '../redis/redis.service';

/** 48-hour timelock in milliseconds (Issue #687). */
export const PLATFORM_FEE_TIMELOCK_MS = 48 * 60 * 60 * 1000;

const TIMELOCK_KEY = 'platform_fee:withdrawal_initiated_at';
const LAST_EXECUTED_KEY = 'platform_fee:last_executed_at';

export interface WithdrawalTimelockStatus {
  /** Whether a withdrawal has been initiated (pending timelock expiry). */
  pendingWithdrawal: boolean;
  /** ISO timestamp when the withdrawal was initiated, if pending. */
  initiatedAt: string | null;
  /** ISO timestamp when the timelock expires and withdrawal is allowed. */
  availableAt: string | null;
  /** Seconds remaining until the timelock expires (0 when already elapsed). */
  secondsRemaining: number;
  /** Whether the timelock has elapsed and execution is now allowed. */
  canExecute: boolean;
  /** ISO timestamp of the last successfully executed withdrawal, if any. */
  lastExecutedAt: string | null;
}

/**
 * Enforces a 48-hour timelock on platform fee withdrawals (Issue #687).
 *
 * Flow:
 *   1. Admin calls initiateWithdrawal() — records timestamp in Redis.
 *   2. After 48 h, admin calls executeWithdrawal() — validates delay has
 *      elapsed, records execution, clears pending state, emits event.
 *   3. Early execution attempts are rejected with 403.
 *
 * The timelock state is stored in Redis so it survives server restarts.
 */
@Injectable()
export class PlatformFeeTimelockService {
  private readonly logger = new Logger(PlatformFeeTimelockService.name);

  constructor(private readonly redisService: RedisService) {}

  /**
   * Initiate a withdrawal request.
   * Records the current timestamp; the withdrawal may be executed after
   * PLATFORM_FEE_TIMELOCK_MS (48 h) has elapsed.
   *
   * Throws if a withdrawal is already pending.
   */
  async initiateWithdrawal(): Promise<{
    initiatedAt: string;
    availableAt: string;
    message: string;
  }> {
    const existing = await this.redisService.get(TIMELOCK_KEY);
    if (existing) {
      const initiatedAt = new Date(Number(existing));
      const availableAt = new Date(
        initiatedAt.getTime() + PLATFORM_FEE_TIMELOCK_MS,
      );
      const secondsRemaining = Math.max(
        0,
        Math.ceil((availableAt.getTime() - Date.now()) / 1000),
      );
      if (secondsRemaining > 0) {
        throw new BadRequestException(
          `A withdrawal is already pending. It becomes available at ${availableAt.toISOString()} ` +
            `(${secondsRemaining}s remaining).`,
        );
      }
      // The previous pending request has already elapsed but was never
      // executed — we allow a fresh initiation to overwrite it.
    }

    const now = Date.now();
    const initiatedAt = new Date(now).toISOString();
    const availableAt = new Date(now + PLATFORM_FEE_TIMELOCK_MS).toISOString();

    // Store as Unix ms. Key expires after 72 h so stale entries are cleaned up.
    await this.redisService.setex(
      TIMELOCK_KEY,
      72 * 60 * 60, // 72 h TTL in seconds
      String(now),
    );

    this.logger.log(
      `Platform fee withdrawal initiated at ${initiatedAt}. ` +
        `Becomes executable at ${availableAt}.`,
    );

    return {
      initiatedAt,
      availableAt,
      message:
        'Withdrawal initiated. Execute after the 48-hour timelock expires.',
    };
  }

  /**
   * Execute a previously initiated withdrawal.
   * Throws 403 if the 48-hour delay has not yet elapsed.
   * Throws 400 if no withdrawal has been initiated.
   *
   * Returns the execution timestamp on success and emits a log event.
   */
  async executeWithdrawal(): Promise<{
    executedAt: string;
    message: string;
  }> {
    const raw = await this.redisService.get(TIMELOCK_KEY);
    if (!raw) {
      throw new BadRequestException(
        'No pending withdrawal found. Call initiate-withdrawal first.',
      );
    }

    const initiatedAt = new Date(Number(raw));
    const availableAt = new Date(
      initiatedAt.getTime() + PLATFORM_FEE_TIMELOCK_MS,
    );
    const now = Date.now();

    if (now < availableAt.getTime()) {
      const secondsRemaining = Math.ceil(
        (availableAt.getTime() - now) / 1000,
      );
      throw new ForbiddenException(
        `Withdrawal is timelocked. Available at ${availableAt.toISOString()} ` +
          `(${secondsRemaining}s remaining).`,
      );
    }

    // Timelock has elapsed — clear pending state and record execution.
    await this.redisService.del(TIMELOCK_KEY);

    const executedAt = new Date().toISOString();
    await this.redisService.setex(
      LAST_EXECUTED_KEY,
      30 * 24 * 60 * 60, // Keep for 30 days
      executedAt,
    );

    this.logger.log(
      `Platform fee withdrawal executed at ${executedAt}. ` +
        `(Initiated: ${initiatedAt.toISOString()})`,
    );

    // Emit a structured withdrawal event (observable via logs / monitoring).
    this.logger.log(
      JSON.stringify({
        event: 'platform_fee_withdrawal_executed',
        initiatedAt: initiatedAt.toISOString(),
        executedAt,
        timelockDurationMs: PLATFORM_FEE_TIMELOCK_MS,
      }),
    );

    return {
      executedAt,
      message: 'Platform fee withdrawal executed successfully.',
    };
  }

  /**
   * Return the current timelock status.
   * Used by the admin dashboard to show pending / available / idle state.
   */
  async getTimelockStatus(): Promise<WithdrawalTimelockStatus> {
    const raw = await this.redisService.get(TIMELOCK_KEY);
    const lastExecutedAt = await this.redisService.get(LAST_EXECUTED_KEY);

    if (!raw) {
      return {
        pendingWithdrawal: false,
        initiatedAt: null,
        availableAt: null,
        secondsRemaining: 0,
        canExecute: false,
        lastExecutedAt: lastExecutedAt ?? null,
      };
    }

    const initiatedAt = new Date(Number(raw));
    const availableAt = new Date(
      initiatedAt.getTime() + PLATFORM_FEE_TIMELOCK_MS,
    );
    const now = Date.now();
    const secondsRemaining = Math.max(
      0,
      Math.ceil((availableAt.getTime() - now) / 1000),
    );

    return {
      pendingWithdrawal: true,
      initiatedAt: initiatedAt.toISOString(),
      availableAt: availableAt.toISOString(),
      secondsRemaining,
      canExecute: secondsRemaining === 0,
      lastExecutedAt: lastExecutedAt ?? null,
    };
  }
}
