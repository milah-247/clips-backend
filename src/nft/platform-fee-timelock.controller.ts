import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiInternalServerErrorResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { AdminGuard } from '../common/guards/admin.guard';
import {
  PlatformFeeTimelockService,
  PLATFORM_FEE_TIMELOCK_MS,
  WithdrawalTimelockStatus,
} from './platform-fee-timelock.service';

/**
 * Admin endpoints for timelocked platform fee withdrawals (Issue #687).
 *
 * All endpoints are protected by AdminGuard (x-admin-secret header).
 *
 * Withdrawal flow:
 *   1. POST /platform/fees/initiate-withdrawal  — records initiation timestamp
 *   2. (wait 48 hours)
 *   3. POST /platform/fees/execute-withdrawal   — validates delay, executes
 *
 * GET /platform/fees/withdrawal-status returns the current timelock state,
 * including how many seconds remain until execution is permitted.
 */
@ApiTags('platform')
@ApiBearerAuth('access-token')
@ApiUnauthorizedResponse({ description: 'Missing or invalid x-admin-secret header' })
@ApiInternalServerErrorResponse({ description: 'Internal server error' })
@Controller('platform/fees')
@UseGuards(AdminGuard)
export class PlatformFeeTimelockController {
  constructor(
    private readonly timelockService: PlatformFeeTimelockService,
  ) {}

  /**
   * POST /platform/fees/initiate-withdrawal
   * Records the initiation timestamp and starts the 48-hour timelock.
   */
  @Post('initiate-withdrawal')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Initiate a platform fee withdrawal (Issue #687)',
    description:
      'Records the withdrawal initiation timestamp. The actual withdrawal may only be ' +
      `executed after a ${PLATFORM_FEE_TIMELOCK_MS / (60 * 60 * 1000)}-hour timelock has elapsed, ` +
      'providing transparency and reducing risk from compromised admin keys. ' +
      'Throws 400 if a withdrawal is already pending and the timelock has not yet expired.',
  })
  @ApiOkResponse({
    description: 'Withdrawal initiated; timelock started',
    schema: {
      type: 'object',
      properties: {
        initiatedAt: {
          type: 'string',
          format: 'date-time',
          example: '2026-07-31T10:00:00.000Z',
        },
        availableAt: {
          type: 'string',
          format: 'date-time',
          example: '2026-08-02T10:00:00.000Z',
          description: 'Earliest time the withdrawal can be executed',
        },
        message: {
          type: 'string',
          example:
            'Withdrawal initiated. Execute after the 48-hour timelock expires.',
        },
      },
    },
  })
  @ApiBadRequestResponse({
    description: 'A withdrawal is already pending and the timelock has not yet expired',
  })
  async initiateWithdrawal() {
    return this.timelockService.initiateWithdrawal();
  }

  /**
   * POST /platform/fees/execute-withdrawal
   * Executes the withdrawal after the 48-hour timelock has elapsed.
   */
  @Post('execute-withdrawal')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Execute a pending platform fee withdrawal (Issue #687)',
    description:
      'Executes the withdrawal that was previously initiated via initiate-withdrawal. ' +
      'Fails with 403 if the 48-hour timelock has not yet elapsed. ' +
      'Fails with 400 if no withdrawal has been initiated. ' +
      'On success, emits a withdrawal event and records the execution timestamp.',
  })
  @ApiOkResponse({
    description: 'Withdrawal executed successfully',
    schema: {
      type: 'object',
      properties: {
        executedAt: {
          type: 'string',
          format: 'date-time',
          example: '2026-08-02T10:05:00.000Z',
        },
        message: {
          type: 'string',
          example: 'Platform fee withdrawal executed successfully.',
        },
      },
    },
  })
  @ApiBadRequestResponse({ description: 'No pending withdrawal found' })
  @ApiForbiddenResponse({
    description: 'Withdrawal is timelocked — 48-hour delay has not elapsed yet',
  })
  async executeWithdrawal() {
    return this.timelockService.executeWithdrawal();
  }

  /**
   * GET /platform/fees/withdrawal-status
   * Returns the current timelock status for the admin dashboard.
   */
  @Get('withdrawal-status')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Get current platform fee withdrawal timelock status (Issue #687)',
    description:
      'Returns whether a withdrawal is pending, when it becomes executable, ' +
      'and how many seconds remain in the timelock. ' +
      'Includes the timestamp of the last successfully executed withdrawal.',
  })
  @ApiOkResponse({
    description: 'Timelock status returned successfully',
    schema: {
      type: 'object',
      properties: {
        pendingWithdrawal: { type: 'boolean', example: true },
        initiatedAt: {
          type: 'string',
          format: 'date-time',
          nullable: true,
          example: '2026-07-31T10:00:00.000Z',
        },
        availableAt: {
          type: 'string',
          format: 'date-time',
          nullable: true,
          example: '2026-08-02T10:00:00.000Z',
        },
        secondsRemaining: {
          type: 'number',
          example: 86400,
          description: 'Seconds until the timelock expires (0 when executable)',
        },
        canExecute: {
          type: 'boolean',
          example: false,
          description: 'true when the timelock has elapsed and execution is allowed',
        },
        lastExecutedAt: {
          type: 'string',
          format: 'date-time',
          nullable: true,
          example: '2026-07-15T08:30:00.000Z',
        },
      },
    },
  })
  async getWithdrawalStatus(): Promise<WithdrawalTimelockStatus> {
    return this.timelockService.getTimelockStatus();
  }
}
