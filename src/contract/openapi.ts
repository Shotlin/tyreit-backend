import { ERRORS } from './errors.ts';
import { routes, type Route } from './routes.ts';

const params = (path: string) => [...path.matchAll(/:(\w+)/g)].map((m) => m[1]!);

export function buildOpenApi(): string {
  const paths: Record<string, any> = {};
  for (const [id, route] of Object.entries(routes) as [string, Route][]) {
    const url = route.path.replace(/:(\w+)/g, '{$1}');
    const parameters: any[] = params(route.path).map((name) => ({ name, in: 'path', required: true, schema: { type: 'string' } }));
    for (const [name, schema] of Object.entries(route.query ?? {})) {
      const optional = Object.getOwnPropertySymbols(schema).some((s) => (schema as any)[s] === 'Optional');
      parameters.push({ name, in: 'query', required: !optional, schema });
    }
    if (route.idem) parameters.push({ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', format: 'uuid' } });
    const op: any = {
      operationId: id,
      summary: route.summary,
      tags: [route.path.split('/')[2]],
      security: route.auth === 'public' ? [] : route.auth === 'optional' ? [{}, { bearer: [] }] : [{ bearer: [] }],
      responses: {
        200: { description: 'OK', content: { 'application/json': { schema: route.response } } },
        default: { description: 'Error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      },
    };
    if (Array.isArray(route.auth)) op['x-roles'] = route.auth;
    if (parameters.length) op.parameters = parameters;
    if (route.raw) op.requestBody = { required: true, content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } };
    else if (route.body && Object.keys(route.body).length) {
      const required = Object.entries(route.body)
        .filter(([, s]) => !Object.getOwnPropertySymbols(s).some((k) => (s as any)[k] === 'Optional'))
        .map(([k]) => k);
      op.requestBody = { required: true, content: { 'application/json': { schema: { type: 'object', properties: route.body, ...(required.length ? { required } : {}), additionalProperties: false } } } };
    }
    (paths[url] ??= {})[route.method.toLowerCase()] = op;
  }
  return JSON.stringify(
    {
      openapi: '3.1.0',
      info: { title: 'Tyre It API', version: '1.1.0', description: 'Contract v1. Money is integer paise. Days are India calendar days. See contract/README.md.' },
      servers: [{ url: 'http://localhost:4400', description: 'Local development' }],
      components: {
        securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
        schemas: {
          Error: {
            type: 'object',
            required: ['error'],
            properties: {
              error: {
                type: 'object',
                properties: { code: { type: 'string', enum: Object.keys(ERRORS) }, message: { type: 'string' }, details: {}, requestId: { type: 'string' } },
              },
            },
          },
        },
      },
      paths,
    },
    null,
    1,
  );
}
