import {
  Controller,
  Get,
  Post,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  BadRequestException,
  Req,
  HttpCode,
  HttpStatus,
  ParseUUIDPipe,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiConflictResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiPayloadTooLargeResponse,
  ApiQuery,
  ApiSecurity,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { DualAuthGuard } from '../../guards/dual-auth.guard';
import { CurrentUser } from '../../guards/current-user.decorator';
import {
  UploadVideoGuard,
  type UploadVideoRequest,
} from '../../guards/upload-video.guard';
import {
  VideoService,
  VideoResponse,
  VideoInitResponse,
} from './video.service';
import { CreateVideoInitDto } from './dto/create-video-init.dto';
import { CompleteVideoUploadDto } from './dto/complete-video-upload.dto';
import {
  VideoInitResponseDto,
  VideoResponseDto,
} from './dto/video-response.dto';
import {
  ActionSuccessResponseDto,
  ErrorResponseDto,
  ValidationErrorResponseDto,
} from '../../common/dto/error-response.dto';

@ApiTags('Videos')
@ApiBearerAuth()
@ApiSecurity('x-api-key')
@UseGuards(DualAuthGuard)
@Controller('videos')
export class VideoController {
  constructor(private readonly videoService: VideoService) {}

  /**
   * POST /api/v1/videos/init
   * Initialize and authorize a direct-to-cloud upload with quota enforcement
   */
  @Post('init')
  @UseGuards(UploadVideoGuard)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Initialize direct-to-cloud video upload',
    description:
      'Creates a pending video record, acquires an atomic PostgreSQL advisory quota lock, reserves storage allowance (raw size + estimated transcoding overhead), and returns multipart presigned upload URLs.',
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    description:
      'Optional owner-scoped retry key. Use 1–255 visible ASCII characters excluding commas. Repeat the same initialization request to refresh part URLs before completion begins.',
    required: false,
  })
  @ApiConflictResponse({
    description:
      'The key identifies another request or the session can no longer accept parts.',
    type: ErrorResponseDto,
  })
  @ApiServiceUnavailableResponse({
    description:
      'Upload initialization is pending or requires reconciliation. Retry with the same key.',
    type: ErrorResponseDto,
  })
  @ApiCreatedResponse({
    description:
      'Video record created and upload session initialized with presigned part URLs',
    type: VideoInitResponseDto,
  })
  @ApiBadRequestResponse({
    description: 'Validation failed on video parameters or slug format',
    type: ValidationErrorResponseDto,
  })
  @ApiUnauthorizedResponse({
    description: 'Authentication required',
    type: ErrorResponseDto,
  })
  @ApiPayloadTooLargeResponse({
    description: 'Video file size exceeds maximum single file ingestion limit',
    type: ErrorResponseDto,
  })
  async initVideo(
    @CurrentUser('id') userId: string,
    @Body() dto: CreateVideoInitDto,
    @Req() request: UploadVideoRequest,
  ): Promise<VideoInitResponse> {
    const keys = request.headersDistinct['idempotency-key'];
    if (keys && keys.length !== 1) {
      throw new BadRequestException('Supply Idempotency-Key only once');
    }
    return await this.videoService.initVideo(userId, dto, keys?.[0]);
  }

  /**
   * POST /api/v1/videos/complete
   * Confirm completion of direct-to-cloud upload
   */
  @Post('complete')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Complete video upload and trigger transcoding',
    description:
      'Completes multipart upload session, marks video status as "uploaded", and automatically enqueues background HLS transcoding job.',
  })
  @ApiOkResponse({
    description:
      'Video upload confirmed. Background dispatch may still be pending.',
    type: VideoResponseDto,
  })
  @ApiPayloadTooLargeResponse({
    description: 'Upload completion JSON exceeds the 2 MiB limit.',
    type: ErrorResponseDto,
  })
  @ApiBadRequestResponse({
    description: 'Invalid upload completion payload or missing parts',
    type: ValidationErrorResponseDto,
  })
  @ApiUnauthorizedResponse({
    description: 'Authentication required',
    type: ErrorResponseDto,
  })
  @ApiNotFoundResponse({
    description: 'Video not found or not owned by authenticated user',
    type: ErrorResponseDto,
  })
  @ApiConflictResponse({
    description:
      'Session identity, completion evidence or playlist ownership conflicts with the recorded upload.',
    type: ErrorResponseDto,
  })
  @ApiServiceUnavailableResponse({
    description:
      'Upload is busy or verification is unavailable. Retry with identical completion evidence.',
    type: ErrorResponseDto,
  })
  async completeVideo(
    @CurrentUser('id') userId: string,
    @Body() dto: CompleteVideoUploadDto,
  ): Promise<VideoResponse> {
    return await this.videoService.completeVideo(userId, dto);
  }

  /**
   * GET /api/v1/videos
   * List videos for authenticated user with optional playlist filtering
   */
  @Get()
  @ApiOperation({
    summary: 'List user videos',
    description:
      'Retrieves all video assets owned by the caller, optionally filtered by playlistId, sorted by creation date descending.',
  })
  @ApiQuery({
    name: 'playlistId',
    required: false,
    description: 'Optional playlist UUID filter',
    example: 'a0b1c2d3-e4f5-4a6b-8c9d-0e1f2a3b4c5d',
  })
  @ApiOkResponse({
    description: 'Array of video records',
    type: [VideoResponseDto],
  })
  @ApiUnauthorizedResponse({
    description: 'Authentication required',
    type: ErrorResponseDto,
  })
  async listVideos(
    @CurrentUser('id') userId: string,
    @Query('playlistId') playlistId?: string,
  ): Promise<VideoResponse[]> {
    return await this.videoService.listVideos(userId, playlistId);
  }

  /**
   * GET /api/v1/videos/:id
   * Fetch video details for authenticated owner
   */
  @Get(':id')
  @ApiOperation({
    summary: 'Get video details by ID',
    description:
      'Fetches complete metadata, transcoding status, HLS master manifest key, and resolution outputs for a specific video.',
  })
  @ApiParam({
    name: 'id',
    description: 'UUIDv4 identifier of the video',
    example: '3fa85f64-5717-4562-b3fc-2c963f66afa6',
  })
  @ApiOkResponse({
    description: 'Video details found',
    type: VideoResponseDto,
  })
  @ApiUnauthorizedResponse({
    description: 'Authentication required',
    type: ErrorResponseDto,
  })
  @ApiNotFoundResponse({
    description: 'Video not found or not owned by caller',
    type: ErrorResponseDto,
  })
  async getVideo(
    @CurrentUser('id') userId: string,
    @Param('id', new ParseUUIDPipe({ version: '4' })) videoId: string,
  ): Promise<VideoResponse> {
    return await this.videoService.getVideo(userId, videoId);
  }

  /**
   * POST /api/v1/videos/:id/retry
   * Safely retries a failed video transcode job
   */
  @Post(':id/retry')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Retry failed video transcoding',
    description:
      'Rechecks storage capacity, reserves a new execution identity and restarts the three-attempt recovery budget for a failed video.',
  })
  @ApiParam({
    name: 'id',
    description: 'UUIDv4 identifier of the video to retry',
    example: '3fa85f64-5717-4562-b3fc-2c963f66afa6',
  })
  @ApiOkResponse({
    description: 'Retry reserved. Queue delivery may still be pending.',
    type: VideoResponseDto,
  })
  @ApiBadRequestResponse({
    description:
      'Video is not failed, the attempt changed, the source or a new identity is unavailable, or storage quota is exceeded for retry',
    type: ErrorResponseDto,
  })
  @ApiNotFoundResponse({
    description: 'Video not found or not owned by caller',
    type: ErrorResponseDto,
  })
  async retryTranscode(
    @CurrentUser('id') userId: string,
    @Param('id', new ParseUUIDPipe({ version: '4' })) videoId: string,
  ): Promise<VideoResponse> {
    return await this.videoService.retryTranscode(videoId, userId);
  }

  /**
   * DELETE /api/v1/videos/:id
   * Delete video, release storage quota, and update playlist counts
   */
  @Delete(':id')
  @ApiOperation({
    summary: 'Delete video and release storage quota',
    description:
      'Deletes the video record, releases active storage quota and decrements a confirmed playlist membership. Records cleanup evidence for later processing. Physical objects may remain in storage.',
  })
  @ApiParam({
    name: 'id',
    description: 'UUIDv4 identifier of the video to delete',
    example: '3fa85f64-5717-4562-b3fc-2c963f66afa6',
  })
  @ApiOkResponse({
    description: 'Video successfully deleted and storage quota released',
    type: ActionSuccessResponseDto,
  })
  @ApiUnauthorizedResponse({
    description: 'Authentication required',
    type: ErrorResponseDto,
  })
  @ApiNotFoundResponse({
    description: 'Video not found or not owned by caller',
    type: ErrorResponseDto,
  })
  @ApiConflictResponse({
    description:
      'Playlist membership, stored total or storage ownership requires review',
    type: ErrorResponseDto,
  })
  @ApiServiceUnavailableResponse({
    description: 'Deletion transaction unavailable. Retry later.',
    type: ErrorResponseDto,
  })
  async deleteVideo(
    @CurrentUser('id') userId: string,
    @Param('id', new ParseUUIDPipe({ version: '4' })) videoId: string,
  ): Promise<{ success: boolean; id: string }> {
    return await this.videoService.deleteVideo(userId, videoId);
  }
}
