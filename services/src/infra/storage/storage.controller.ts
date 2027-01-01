import {
  Controller,
  Query,
  Res,
  Req,
  Put,
  Get,
  Inject,
  Optional,
} from '@nestjs/common';
import {
  ApiTags,
  ApiParam,
  ApiOperation,
  ApiQuery,
  ApiHeader,
  ApiOkResponse,
  ApiResponse,
  ApiBadRequestResponse,
  ApiConsumes,
  ApiProduces,
} from '@nestjs/swagger';
import { createHash } from 'node:crypto';
import {
  artifactKey,
  artifactMime,
  publishedObject,
  isGenerationAlias,
} from './artifact-origin';
import { StorageService, StorageTransferError } from './storage.service';
import {
  canonicalRawKey,
  isRawKey,
  rawOrigin,
  type RawOrigin,
} from './raw-origin';
import { receivePart } from './local-multipart';
import type { Request, Response } from 'express';
import * as fs from 'fs';
import * as path from 'path';
import { DRIZZLE_DB } from '../../database/database.module';
import type { DrizzleDb } from '../../database/database.module';
import { StorageUploadResponseDto } from './dto/storage-upload-response.dto';
import { ErrorResponseDto } from '../../common/dto/error-response.dto';

@ApiTags('Storage')
@Controller('storage')
export class StorageController {
  constructor(
    @Inject(DRIZZLE_DB)
    private readonly db: DrizzleDb,
    @Optional() private readonly storage?: StorageService,
  ) {}

  @Put('mock-upload')
  @ApiOperation({
    summary: 'Upload one part of a local multipart session',
    description:
      'Checks the session and exact part length, then returns a SHA-256 ETag. Only identical retries are accepted.',
  })
  @ApiConsumes('application/octet-stream')
  @ApiQuery({
    name: 'bucketId',
    type: String,
    required: true,
    description: 'Bucket bound to the local upload',
  })
  @ApiQuery({
    name: 'partNumber',
    required: true,
    description: '1-indexed chunk part number',
    example: '1',
  })
  @ApiQuery({
    name: 'uploadId',
    required: true,
    description: 'Multipart upload session ID',
    example: 'vdr_upl_b16685fb-7536-415e-8ad2-7339e8124911',
  })
  @ApiQuery({
    name: 'key',
    required: true,
    description: 'Object storage key path',
    example: 'raw/local/3fa85f64-5717-4562-b3fc-2c963f66afa6.mp4',
  })
  @ApiOkResponse({
    description: 'Chunk successfully saved and ETag generated',
    type: StorageUploadResponseDto,
  })
  async handleMockUpload(
    @Query('partNumber') partNumber: string,
    @Query('uploadId') uploadId: string,
    @Query('key') key: string,
    @Res() res: Response,
    @Req() req: Request,
  ) {
    const etag = await receivePart(
      uploadId,
      key,
      req.query.bucketId,
      partNumber,
      req,
    );

    // S3-compatible ETag response header
    res.setHeader('ETag', etag);
    res.setHeader('Access-Control-Expose-Headers', 'ETag');

    return res.status(200).json({
      success: true,
      partNumber: Number(partNumber),
      uploadId,
      etag,
    });
  }

  @Get('stream')
  @ApiOperation({
    summary:
      'Stream video or HLS manifest for playback in local development or provider fallback mode',
    description:
      'Supports HTTP Range requests (206 Partial Content) for seeking through video playback, or delivers master.m3u8 manifests.',
  })
  @ApiProduces('video/mp4', 'application/vnd.apple.mpegurl', 'video/webm')
  @ApiQuery({
    name: 'key',
    required: true,
    description: 'Storage key path of the video or manifest',
    example: 'raw/local/3fa85f64-5717-4562-b3fc-2c963f66afa6.mp4',
  })
  @ApiHeader({
    name: 'range',
    required: false,
    description: 'HTTP byte range for video seeking (e.g. bytes=0-1048575)',
  })
  @ApiResponse({
    status: 200,
    description: 'Full binary video stream or HLS manifest text',
  })
  @ApiResponse({
    status: 206,
    description:
      'Partial content binary video stream corresponding to requested byte Range',
  })
  @ApiResponse({
    status: 307,
    description:
      'Temporary redirect to the configured R2 origin for a raw preview',
  })
  @ApiBadRequestResponse({
    description: 'Key query parameter missing',
    type: ErrorResponseDto,
  })
  async handleStreamVideo(
    @Query('key') key: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    if (!key) {
      return res.status(400).json({ error: 'Key query parameter is required' });
    }
    return this.serveFileByKey(key, req, res);
  }

  @Get('hls/*')
  @ApiParam({
    name: 'path',
    type: String,
    description:
      'Full slash-separated playlist or segment key beneath the HLS route',
  })
  @ApiHeader({
    name: 'Range',
    required: false,
    description: 'Optional single byte range for the requested asset',
  })
  @ApiProduces('application/vnd.apple.mpegurl', 'video/mp2t')
  @ApiOkResponse({
    description: 'Complete HLS playlist or segment',
    schema: { type: 'string', format: 'binary' },
  })
  @ApiResponse({
    status: 206,
    description: 'Requested byte range',
    schema: { type: 'string', format: 'binary' },
  })
  @ApiResponse({
    status: 416,
    description: 'Requested byte range is unsatisfiable',
  })
  @ApiOperation({
    summary:
      'Deliver HLS master manifests, variant playlists, and video transport stream segments',
    description:
      'Generation assets require the published video pointer, matching inventory and verified origin bytes. Missing playlists never fall back to raw video.',
  })
  @ApiResponse({ status: 404, description: 'Missing or unpublished HLS asset' })
  @ApiResponse({
    status: 503,
    description: 'Origin or verification unavailable',
  })
  async handleHlsStream(@Req() req: Request, @Res() res: Response) {
    const rawPath = req.path || req.url;
    const hlsIndex = rawPath.indexOf('/hls/');
    const key =
      hlsIndex !== -1 ? rawPath.substring(hlsIndex + 5).split('?')[0] : '';

    if (!key) {
      return res.status(400).json({ error: 'HLS path key is required' });
    }

    if (!key.endsWith('.m3u8') && !key.endsWith('.ts'))
      return res.status(404).json({ error: 'HLS resource not found' });
    return this.serveFileByKey(key, req, res);
  }

  private async servePublishedArtifact(
    key: string,
    req: Request,
    res: Response,
  ) {
    res.setHeader('Cache-Control', 'private, no-store');
    if (!this.storage)
      return res.status(503).json({ error: 'Origin unavailable' });
    let bytes: Buffer;
    try {
      const asset = await publishedObject(this.db, key);
      if (!asset)
        return res.status(404).json({ error: 'HLS resource not found' });
      bytes = await this.storage.readArtifact(asset, key);
      if (
        BigInt(bytes.length) !== asset.size ||
        createHash('sha256').update(bytes).digest('hex') !== asset.sha256
      )
        return res.status(503).json({ error: 'Artifact verification failed' });
    } catch (error) {
      if (
        error instanceof StorageTransferError &&
        error.reason === 'source_missing'
      )
        return res.status(404).json({ error: 'HLS resource not found' });
      return res.status(503).json({ error: 'Origin unavailable' });
    }

    res.setHeader('Content-Type', artifactMime(key));
    res.setHeader('Accept-Ranges', 'bytes');
    const range = req.headers.range;
    if (!range) return res.status(200).send(bytes);
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    const start = match?.[1]
      ? Number(match[1])
      : Math.max(0, bytes.length - Number(match?.[2]));
    const end =
      match?.[1] && match[2]
        ? Math.min(Number(match[2]), bytes.length - 1)
        : bytes.length - 1;
    if (!match || start > end) {
      res.setHeader('Content-Range', 'bytes */' + bytes.length);
      return res.status(416).end();
    }
    res.setHeader('Content-Range', `bytes ${start}-${end}/${bytes.length}`);
    return res.status(206).send(bytes.subarray(start, end + 1));
  }

  /**
   * Internal helper to serve video, HLS manifest, or transport stream segment
   */
  private async serveFileByKey(key: string, req: Request, res: Response) {
    if (typeof key !== 'string' || (isRawKey(key) && !canonicalRawKey(key)))
      return res.status(404).json({ error: 'Local object not found' });
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', '*');
    if (artifactKey(key)) return this.servePublishedArtifact(key, req, res);
    if (isGenerationAlias(key) || key.includes('%'))
      return res.status(404).json({ error: 'Invalid storage key' });
    let origin: RawOrigin | undefined;
    try {
      origin = await rawOrigin(this.db, key);
    } catch {
      return res.status(503).json({ error: 'Storage identity unavailable' });
    }

    const objectsDir = path.join(process.cwd(), 'storage_local', 'objects');
    const filePath = path.join(objectsDir, key.replace(/[/\\]/g, '_'));

    if (
      origin?.backend === 'r2' ||
      (!origin && isRawKey(key) && !fs.existsSync(filePath))
    ) {
      const url = this.storage?.rawRedirect(key, origin);
      if (url) return res.redirect(307, url);
      return res.status(404).json({ error: 'Local object not found' });
    }

    const isHls =
      key.endsWith('.m3u8') ||
      key.endsWith('.ts') ||
      key.includes('.m3u8') ||
      key.includes('.ts');

    // If local video or HLS segment exists on disk, stream with HTTP 206 Partial Content (range requests)
    if (fs.existsSync(filePath)) {
      const stat = fs.statSync(filePath);
      const fileSize = stat.size;
      const range = req.headers.range;

      if (filePath.endsWith('.m3u8')) {
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      } else if (filePath.endsWith('.ts')) {
        res.setHeader('Content-Type', 'video/mp2t');
      } else if (filePath.endsWith('.webm')) {
        res.setHeader('Content-Type', 'video/webm');
      } else {
        res.setHeader('Content-Type', 'video/mp4');
      }
      res.setHeader('Accept-Ranges', 'bytes');

      if (range) {
        const parts = range.replace(/bytes=/, '').split('-');
        const start = parseInt(parts[0], 10);
        const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
        const chunksize = end - start + 1;

        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
        res.setHeader('Content-Length', chunksize);

        const fileStream = fs.createReadStream(filePath, { start, end });
        return fileStream.pipe(res);
      } else {
        res.status(200);
        res.setHeader('Content-Length', fileSize);
        const fileStream = fs.createReadStream(filePath);
        return fileStream.pipe(res);
      }
    }

    // If an HLS segment or manifest is missing, return 404 Not Found rather than redirecting to MP4
    if (isHls) {
      return res.status(404).json({
        statusCode: 404,
        message: `HLS resource not found for key: ${key}`,
        error: 'Not Found',
      });
    }

    // Return 404 Not Found if requested storage asset does not exist
    return res.status(404).json({
      statusCode: 404,
      message: `Storage asset not found for key: ${key}`,
      error: 'Not Found',
    });
  }
}
