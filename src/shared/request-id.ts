import { randomUUID } from 'node:crypto';

// Id de correlación del servicio: `req_` + UUID v4 sin guiones (32 hex). Lo usa `genReqId`
// de Fastify. Nunca se toma un id enviado por el cliente.
export const generateRequestId = (): string => `req_${randomUUID().replaceAll('-', '')}`;
