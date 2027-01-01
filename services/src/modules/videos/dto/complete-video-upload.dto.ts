import {
  IsString,
  IsNotEmpty,
  IsUUID,
  IsInt,
  Min,
  ArrayNotEmpty,
  ValidateNested,
  Max,
  IsArray,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty } from '@nestjs/swagger';

export class CompletedPartDto {
  @ApiProperty({
    description: '1-indexed sequential part number of the uploaded chunk',
    example: 1,
    minimum: 1,
  })
  @IsInt()
  @Min(1)
  PartNumber: number;

  @ApiProperty({
    description:
      'ETag identifier returned by storage upon completing this chunk upload',
    example: '"d41d8cd98f00b204e9800998ecf8427e"',
  })
  @IsString()
  @IsNotEmpty()
  ETag: string;
}

export class CompleteVideoUploadDto {
  @ApiProperty({
    description:
      'UUIDv4 identifier of the video returned during initialization',
    example: '3fa85f64-5717-4562-b3fc-2c963f66afa6',
    format: 'uuid',
  })
  @IsUUID('4', { message: 'videoId must be a valid UUID' })
  @IsNotEmpty()
  videoId: string;

  @ApiProperty({
    description: 'Storage object key assigned during initialization',
    example: 'raw/r2/3fa85f64-5717-4562-b3fc-2c963f66afa6.mp4',
  })
  @IsString()
  @IsNotEmpty()
  storageKey: string;

  @ApiProperty({
    description:
      'Total video duration in seconds detected by client file reader',
    example: 120,
    minimum: 0,
  })
  @Type(() => Number)
  @IsInt()
  @Min(0, { message: 'Duration must be a non-negative integer' })
  @Max(2147483647)
  duration: number;

  @ApiProperty({
    description: 'Exact multipart upload ID returned during initialization',
    example: 'upload_session_abc123',
  })
  @IsNotEmpty()
  @IsString()
  uploadId: string;

  @ApiProperty({
    description:
      'All completed parts in sequential order, starting at 1, with their original ETags',
    type: [CompletedPartDto],
  })
  @IsArray()
  @ArrayNotEmpty()
  @ValidateNested({ each: true })
  @Type(() => CompletedPartDto)
  parts: CompletedPartDto[];
}
