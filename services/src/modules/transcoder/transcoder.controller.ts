import {
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  RawBody,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiOkResponse,
  ApiAcceptedResponse,
  ApiConflictResponse,
  ApiServiceUnavailableResponse,
  ApiBadRequestResponse,
  ApiUnauthorizedResponse,
  ApiNotFoundResponse,
  ApiHeader,
  ApiParam,
  ApiBearerAuth,
  ApiSecurity,
} from '@nestjs/swagger';
import { TranscoderService } from './transcoder.service';
import { TranscoderWebhookDto } from './dto/transcoder-webhook.dto';
import {
  TranscoderProcessResponseDto,
  TranscoderWebhookResponseDto,
} from './dto/transcoder-response.dto';
import { DualAuthGuard } from '../../guards/dual-auth.guard';
import { CurrentUser } from '../../guards/current-user.decorator';
import {
  ErrorResponseDto,
  ValidationErrorResponseDto,
} from '../../common/dto/error-response.dto';

@ApiTags('Transcoder')
@Controller('transcoder')
export class TranscoderController {
  constructor(private readonly transcoderService: TranscoderService) {}

  @Post('webhook')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Webhook endpoint for external cloud transcoders',
    description:
      'Sign the complete raw JSON with HMAC-SHA256. New callbacks require receiptVersion 1, generationId, inventorySha256 and the exact staged result fields. Only attempts marked at cutover can use the legacy payload.',
  })
  @ApiHeader({
    name: 'x-transcoder-signature',
    required: true,
    description:
      'HMAC-SHA256 signature calculated over raw payload using transcoder secret',
    example: 'a6b28f1e948c2...39e',
  })
  @ApiOkResponse({
    description:
      'success is true for a verified publication or its exact replay. A registered failure, conflicting evidence or stale ownership returns success false.',
    type: TranscoderWebhookResponseDto,
  })
  @ApiServiceUnavailableResponse({
    description:
      'Origin verification unavailable. Retry the same signed receipt.',
    type: ErrorResponseDto,
  })
  @ApiBadRequestResponse({
    description: 'Invalid webhook payload structure',
    type: ValidationErrorResponseDto,
  })
  @ApiUnauthorizedResponse({
    description: 'HMAC signature missing or mismatch',
    type: ErrorResponseDto,
  })
  async handleWebhook(
    @Headers('x-transcoder-signature') signature: string | undefined,
    @Body() dto: TranscoderWebhookDto,
    @Req() req?: any,
    @RawBody() rawBody?: Buffer,
  ): Promise<TranscoderWebhookResponseDto> {
    const rawPayload = rawBody ?? (req?.rawBody as Buffer | undefined);
    return await this.transcoderService.handleWebhook(
      signature,
      rawPayload,
      dto,
    );
  }

  @Post('process/:videoId')
  @UseGuards(DualAuthGuard)
  @ApiBearerAuth()
  @ApiSecurity('x-api-key')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Trigger manual transcoding for an uploaded video',
    description:
      'Submits an asynchronous HLS transcoding job to the Redis transcode queue for a previously uploaded video.',
  })
  @ApiParam({
    name: 'videoId',
    description: 'UUIDv4 identifier of the video to transcode',
    example: '3fa85f64-5717-4562-b3fc-2c963f66afa6',
    format: 'uuid',
  })
  @ApiAcceptedResponse({
    description: 'Current dispatch confirmed, including an already queued attempt',
    type: TranscoderProcessResponseDto,
  })
  @ApiUnauthorizedResponse({
    description: 'Authentication required',
    type: ErrorResponseDto,
  })
  @ApiNotFoundResponse({
    description: 'Video record not found or not owned by user',
    type: ErrorResponseDto,
  })
  @ApiConflictResponse({
    description: 'Video is not eligible for dispatch',
    type: ErrorResponseDto,
  })
  @ApiServiceUnavailableResponse({
    description: 'Queue delivery could not be confirmed',
    type: ErrorResponseDto,
  })
  async triggerProcessing(
    @Param('videoId', new ParseUUIDPipe()) videoId: string,
    @CurrentUser('id') userId: string,
  ): Promise<TranscoderProcessResponseDto> {
    await this.transcoderService.enqueueManualTranscode(videoId, userId);

    return { status: 'enqueued', videoId };
  }
}
