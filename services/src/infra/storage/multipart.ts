import {
  BadRequestException,
  ConflictException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { CompletedPart } from './storage.service';

export type UploadTarget = {
  backend: 'local' | 'r2';
  bucket: string;
  key: string;
  size: number;
};

export const PART_SIZE = 5 * 1024 * 1024;

export function partCount(size: number) {
  const count = Math.ceil(size / PART_SIZE);
  if (!Number.isSafeInteger(size) || size <= 0 || count > 10000)
    throw new BadRequestException('Invalid multipart size');
  return count;
}

export function partLength(size: number, number: number) {
  if (!Number.isSafeInteger(number) || number < 1 || number > partCount(size))
    throw new BadRequestException('Invalid part number');
  return Math.min(PART_SIZE, size - (number - 1) * PART_SIZE);
}

export function partDigests(target: UploadTarget, parts: CompletedPart[]) {
  if (!Array.isArray(parts) || parts.length !== partCount(target.size))
    throw new BadRequestException('Incomplete upload inventory');
  const format =
    target.backend === 'local' ? /^[a-f0-9]{64}$/ : /^[a-f0-9]{32}$/;
  return parts.map((part, index) => {
    if (part?.PartNumber !== index + 1 || typeof part.ETag !== 'string')
      throw new BadRequestException('Invalid upload inventory');
    const digest = part.ETag.replace(/^"([^"]+)"$/, '$1');
    if (!format.test(digest))
      throw new BadRequestException('Invalid part checksum');
    return digest;
  });
}

export function mismatch(): never {
  throw new ConflictException('Upload evidence does not match');
}

export function unavailable(): never {
  throw new ServiceUnavailableException('Upload verification unavailable');
}
