import { Ajv } from 'ajv';
import type { FastifyRouteSchemaDef } from 'fastify/types/schema.js';

// AUT-24: el ajv por defecto de Fastify trae `coerceTypes: 'array'` y `removeAdditional: true`: convierte `"true"`, `1` o
// `["true"]` en `true`, `5` en `"5"` y `null` en `""`, y descarta los campos extra en silencio. Las rutas de la consola
// (AUT-24 a AUT-26) lo reemplazan por este compilador estricto: un tipo incorrecto o un campo extra (con
// `additionalProperties: false`) es un 400, y el body llega al handler exactamente como vino.
const ajv = new Ajv({ strict: true, coerceTypes: false, removeAdditional: false, allErrors: false, useDefaults: false });

export const strictValidatorCompiler = ({ schema }: FastifyRouteSchemaDef<unknown>) => {
  const validate = ajv.compile(schema as object);
  return (data: unknown) => (validate(data) ? { value: data } : { error: validate.errors as unknown as Error });
};
