import type { Server } from 'node:http';

// Absolute HTTP request/header deadlines do not apply to upgraded WebSockets.
// Streaming downloads keep their own domain deadlines/revocation fences.
export function secureHttpServer(server: Server) {
  server.headersTimeout = 15_000;
  server.requestTimeout = 120_000;
  server.keepAliveTimeout = 5000;
  server.maxRequestsPerSocket = 1000;
  server.maxHeadersCount = 100;
  return server;
}
