import { ConflictError, NotFoundError } from '@approval-gateway/core';
import { ZodError } from 'zod';

type Handler<Context> = (request: Request, context: Context) => Promise<Response> | Response;

/** Maps engine errors to HTTP statuses. Anything unexpected is a 500, which adapters treat as deny. */
export function route<Context>(handler: Handler<Context>): Handler<Context> {
    return async (request, context) => {
        try {
            return await handler(request, context);
        } catch (error) {
            if (error instanceof ZodError) {
                return Response.json({ error: 'invalid_request', issues: error.issues }, { status: 400 });
            }
            if (error instanceof SyntaxError) {
                return Response.json({ error: 'invalid_json', message: error.message }, { status: 400 });
            }
            if (error instanceof NotFoundError) {
                return Response.json({ error: 'not_found', message: error.message }, { status: 404 });
            }
            if (error instanceof ConflictError) {
                return Response.json({ error: 'conflict', message: error.message }, { status: 409 });
            }
            console.error('[approval-gateway] request failed:', error);
            return Response.json({ error: 'internal_error' }, { status: 500 });
        }
    };
}

/**
 * State-changing routes only accept JSON bodies. A page on another origin
 * cannot send `application/json` without a CORS preflight, which this server
 * never approves, so a stray website cannot approve actions on localhost.
 */
export async function readJson(request: Request): Promise<unknown> {
    const contentType = request.headers.get('content-type') ?? '';
    if (!contentType.toLowerCase().startsWith('application/json')) {
        throw new SyntaxError('Content-Type must be application/json');
    }
    return request.json();
}
