import { ApiProperty } from '@nestjs/swagger';

export class StorageUploadResponseDto {
  @ApiProperty({
    description: 'Whether chunk write succeeded',
    example: true,
  })
  success: boolean;

  @ApiProperty({
    description: 'Part number written',
    example: 1,
  })
  partNumber: number;

  @ApiProperty({
    description: 'Upload session identifier',
    example: 'vdr_upl_b16685fb-7536-415e-8ad2-7339e8124911',
  })
  uploadId: string;

  @ApiProperty({
    description: 'S3-compatible ETag checksum string generated for chunk',
    example:
      '"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"',
  })
  etag: string;
}
