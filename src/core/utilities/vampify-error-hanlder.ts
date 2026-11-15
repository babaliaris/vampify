import { QueryError } from 'mysql2';
import { STATUS_CODES } from 'node:http';
import { VampifyInstance, VampifyStandardResponseErrors } from '../vampify-literals.js';
import { VAMPIFY_ENV_LITERALS } from '../plugins/environment.js';

import {
  FastifyError,
  FastifyRequest,
  FastifyReply
  }
  from 'fastify';

// Property set on an error whose rejection was already logged (with its message & debug data)
// before it was thrown, so the global error handler doesn't log it a second time.
const VAMPIFY_LOGGED_KEY = "vampify_logged";


/**
 * Marks an error as already logged, so the global error handler sends the reply without logging it again.
 * Use it when you log a rejection yourself (with the precise reason & data) and then throw the HTTP error.
 *
 * @param error The error to throw.
 * @returns The same error, for `throw vampifyMarkErrorLogged(err)`.
 */
export function vampifyMarkErrorLogged<T extends object>(error: T): T
{
  (error as any)[VAMPIFY_LOGGED_KEY] = true;
  return error;
}


/**
 * True if the error was marked with vampifyMarkErrorLogged().
 */
export function vampifyIsErrorLogged(error: unknown): boolean
{
  return !!error && typeof error === "object" && (error as any)[VAMPIFY_LOGGED_KEY] === true;
}


/**
 * Extend the base QueryError to include the optional SQL string
 * that the driver attaches at runtime.
 */
interface MySqlDriverError extends QueryError
{
  sql?: string;
}

/**
 * The `error` title of an error response, e.g. 404 -> "Not Found".
 *
 * Taken from VampifyStandardResponseErrors, so the body matches the response schema
 * routes spread into their `response`. Error class names (e.g. "NotFoundError") would
 * differ from it, and routes without a response schema would send them as they are.
 */
export function vampifyErrorTitle(status: number): string
{
  const schema = (VampifyStandardResponseErrors as Record<number, { properties: { error: { const: string } } } | undefined>)[status];
  return schema?.properties.error.const ?? STATUS_CODES[status] ?? 'Error';
}


/**
 * The MySQL errors turned into a client error reply. Any other database error is a 500.
 */
const DB_ERROR_REPLIES: Record<string, { status: 400 | 409, message: string }> =
{
  ER_DUP_ENTRY             : { status: 409, message: 'This record already exists.' },
  ER_NO_REFERENCED_ROW_2   : { status: 400, message: 'Related record not found.' },
  ER_NO_REFERENCED_ROW     : { status: 400, message: 'Related record not found.' },
  ER_DATA_TOO_LONG         : { status: 400, message: 'Value is too long for the database field.' },
  ER_WARN_DATA_OUT_OF_RANGE: { status: 400, message: 'Numeric value is out of range.' },

  // Deleting/updating a parent row that other rows still reference.
  ER_ROW_IS_REFERENCED_2   : { status: 409, message: 'This record is still referenced by other records.' },
  ER_ROW_IS_REFERENCED     : { status: 409, message: 'This record is still referenced by other records.' }
};


function isDatabaseError(error: unknown): error is MySqlDriverError
{
  // Check the error itself OR its cause (Drizzle wraps the driver error)
  const target = (error && typeof error === 'object' && 'cause' in error) 
    ? (error as any).cause 
    : error;

  return (
    target !== null && typeof target === 'object' &&
    'code' in target && 'errno' in target
  );
}




export function vampifyInitializeErrorHandling(fastify: VampifyInstance)
{
  // Use fastify.log if the instance is still alive
  const handleFatal = (reason: unknown, promise: Promise<unknown>) =>
  {
    // Log using the fastify logger.
    if (fastify) fastify.log.fatal({ promise, reason }, 'VAMPIFY CRITICAL: Unhandled Rejection');

    // Force logging to the console, if in TEST or DEV mode.
    if (process.env.NODE_ENV === VAMPIFY_ENV_LITERALS.RUN_MODE_DEV || 
        process.env.NODE_ENV === VAMPIFY_ENV_LITERALS.RUN_MODE_TEST)
    {
        console.error('\n' + '='.repeat(50));
        console.error('VAMPIFY CRITICAL: UNHANDLED REJECTION');
        console.error('This usually means you forgot to "await" an async function.');
        console.error('-'.repeat(50));
        console.error('Reason:', reason instanceof Error ? reason.stack : reason);
        console.error('='.repeat(50) + '\n');
    }

    process.exit(1);
  };

  // Set the Fatal Handler ONLY ONCE, since this code will run multiple times in the same process!
  if (process.listenerCount('unhandledRejection') === 0)
  {
    process.on('unhandledRejection', handleFatal);
  }


  // Set Fastify Global Error Handler.
  fastify.setErrorHandler((error: FastifyError, request: FastifyRequest, reply: FastifyReply) =>
  {
    const dbError         = error.cause && isDatabaseError(error.cause) ? error.cause : error;
    const isDebuggable    = fastify.vampifyIsDevMode() || fastify.vampifyIsTestMode();

    // Handle Validation Errors (TypeBox/Ajv)
    if (error.validation)
    {
      return reply.status(400).send(
      {
        statusCode: 400,
        error     : 'Bad Request',
        message   : 'The data provided is invalid.',
        reqId     : request.id,
        details   : error.validation
      });
    }


    // Handle Database Errors (MariaDB/MySQL)
    // Only the known codes become a client error. Any other database error falls through
    // to the 500 below, which logs it once as an error (with its code & sql).
    if (isDatabaseError(dbError) && Object.hasOwn(DB_ERROR_REPLIES, dbError.code))
    {
      const dbReply = DB_ERROR_REPLIES[dbError.code];

      // Log a warning, to know that database errors are happening during production.
      request.log.warn({ dbCode: dbError.code, sql: dbError.sql }, 'Database Error Intercepted');

      return reply.status(dbReply.status).send(
      {
        statusCode: dbReply.status,
        error     : vampifyErrorTitle(dbReply.status),
        message   : dbReply.message,
        reqId     : request.id,
        details   : isDebuggable ? error.message : ""
      });
    }

    // Handle Explicit HTTP Errors (e.g., throw fastify.httpErrors.notFound())
    // These already have a statusCode attached from @fastify/sensible.
    // A 4xx is a rejected request, not a server failure, so it's logged as a warning (once:
    // vampifyAbort() and vampifyAuth already log their rejections with the reason, and mark them).
    if (error.statusCode && error.statusCode < 500)
    {
      if (!vampifyIsErrorLogged(error)) request.log.warn(error, `[HTTP ERROR]: ${error.message}`);

      return reply.status(error.statusCode).send(
      {
        statusCode: error.statusCode,
        error     : vampifyErrorTitle(error.statusCode),
        message   : error.message,
        reqId     : request.id,
        details   : isDebuggable ? ((error as any).details || undefined) : undefined
      });
    }

    // Unhandled Exceptions (500 Internel Server Errors)

    // Log the error (unless it was already logged, e.g. by vampifyAbort() with a 5xx status).
    if (!vampifyIsErrorLogged(error)) request.log.error(error, `[INTERNAL SERVER ERROR]: ${error.message}`);

    // Return the error to the response.
    const status = error.statusCode || 500;
    return reply.status(status).send(
    {
      statusCode: status,
      error     : vampifyErrorTitle(status),
      message   : isDebuggable ? error.message  : 'Internal Server Error',
      reqId     : request.id,
      stack     : isDebuggable ? error.stack    : {},
      details   : isDebuggable ? ((error as any).details || undefined) : undefined
    });
  });
}
