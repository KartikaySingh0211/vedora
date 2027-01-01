import {
  BadRequestException,
  PayloadTooLargeException,
  type RawBodyRequest,
} from '@nestjs/common';
import { json, type RequestHandler } from 'express';
import type { IncomingMessage } from 'node:http';

// Room for all 10,000 quoted part checksums without increasing the default
// JSON allowance for the rest of the API. Match Nest's rawBody behavior.
const uploadParser = (limit: number) =>
  json({
    limit,
    verify(request: RawBodyRequest<IncomingMessage>, _response, bytes) {
      request.rawBody = bytes;
    },
  });

const parseCompletion = uploadParser(2 * 1024 * 1024);
const parseInit = uploadParser(100 * 1024);

// Register the wrapper before Nest initializes the default parsers. Mounting
// Express's jsonParser directly would suppress Nest's global JSON parser.
export const uploadCompletionJson: RequestHandler = (
  request,
  response,
  next,
) => {
  const route = /^\/api\/v1\/videos\/(complete|init)\/?$/i.exec(request.path);
  if (request.method !== 'POST' || !route) return next();
  const complete = route[1].toLowerCase() === 'complete';
  const parse = complete ? parseCompletion : parseInit;

  parse(request, response, (error?: unknown) => {
    if (!error) return next();
    // Parser errors may include raw input, provider IDs and part checksums.
    // Forward only safe exceptions to the global response and logging filter.
    if (
      typeof error === 'object' &&
      'status' in error &&
      error.status === 413
    ) {
      return next(
        new PayloadTooLargeException(
          complete
            ? 'Upload completion JSON exceeds 2 MiB'
            : 'Upload initialization JSON exceeds 100 KiB',
        ),
      );
    }
    next(
      new BadRequestException(
        complete
          ? 'Invalid upload completion JSON'
          : 'Invalid upload initialization JSON',
      ),
    );
  });
};
