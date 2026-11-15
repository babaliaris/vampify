import fp from "fastify-plugin";
import { VAMPIFY_DEBUG_MSG } from "../vampify-literals.js";
import { FastifyInstance, FastifyRequest } from "fastify";
import { vampifyMarkErrorLogged } from "../utilities/vampify-error-hanlder.js";



const STATUS_TO_REASON: Record<number, keyof typeof VAMPIFY_DEBUG_MSG.REASON> =
{
    400: VAMPIFY_DEBUG_MSG.REASON.BAD_REQUEST,
    401: VAMPIFY_DEBUG_MSG.REASON.UNAUTHORIZED,
    403: VAMPIFY_DEBUG_MSG.REASON.FORBIDDEN,
    404: VAMPIFY_DEBUG_MSG.REASON.NOT_FOUND,
    409: VAMPIFY_DEBUG_MSG.REASON.CONFLICT,
    413: VAMPIFY_DEBUG_MSG.REASON.PAYLOAD_TOO_LARGE,
    422: VAMPIFY_DEBUG_MSG.REASON.VALIDATION_FAILED,
    429: VAMPIFY_DEBUG_MSG.REASON.TOO_MANY_REQUESTS,
    500: VAMPIFY_DEBUG_MSG.REASON.INTERNAL_SERVER_ERROR,
    503: VAMPIFY_DEBUG_MSG.REASON.SERVICE_UNAVAILABLE
};



function abortEndpoint(req: FastifyRequest, condition: any, requestedStatus: number, debugMsg: string, payload?: any, runBeforeAbort?: ()=> Promise<void> | void ): any
{
    // A non-error status (e.g. 200) is a misuse: abort with a 500 (logged as an error) instead.
    const status    = requestedStatus >= 400 && requestedStatus <= 599 ? requestedStatus : 500;

    // Make sure, that in production mode the debug msg IS NOT LEAKED!
    const reason    = STATUS_TO_REASON[status] || VAMPIFY_DEBUG_MSG.REASON.INTERNAL_SERVER_ERROR;
    const finalMsg  = req.server.vampifyIsProdMode() ? reason : debugMsg;

    // If condition is true, return.
    if (condition) return condition;

    // Wrap the login inside a function, so that it can be run
    // after the runBeforeAbort() ends or in any other way.
    const buildAndThrowError = () =>
    {
      // Error.
      if (status >= 500)
      {
        req.log.error(
        {
          reason  : reason,
          status  : status,
          payload : payload
        }, debugMsg);
      }

      // Warning.
      else
      {
        req.log.warn(
        {
          reason  : reason,
          status  : status,
          payload : payload
        }, debugMsg);
      }

      // Create the HTTP error for the status code. createError(), not getHttpError(): the latter
      // throws a TypeError for codes it can't map (e.g. 418), while createError() handles every 4xx/5xx.
      const error = req.server.httpErrors.createError(status, finalMsg);

      // Attach the payload to the final error object (details).
      (error as any).details = payload;

      // Already logged above (with the debug message & payload): the error handler must not log it again.
      throw vampifyMarkErrorLogged(error);
    };

    // If a custom callback is provided, check if it's asynchronous
    if (runBeforeAbort)
    {
      const result = runBeforeAbort();

      // If runBeforeAbort returns a Promise, chain the throw after resolution
      if (result instanceof Promise)
      {
        return result.then(() => buildAndThrowError());
      }
    }

    // Standard synchronous throw (stops endpoint execution IMMEDIATELY)
    buildAndThrowError();
};



const vampifyUtilitiesPlugin = fp(async (fastify: FastifyInstance) =>
{
    // Decorate the abort function in the request object.
    fastify.decorateRequest('vampifyAbort',
    function (this: FastifyRequest, condition: any, status: number, debug_msg: string, payload?: any, runBeforeAbort?: ()=> Promise<void> | void): any
    {
        return abortEndpoint(this, condition, status, debug_msg, payload, runBeforeAbort);
    });
});




declare module 'fastify' {

  interface FastifyRequest
  {
    /**
     * Aborts the endpoint by throwing a @fastify/sensible HTTP error.
     * 
     * This function uses fastify.log() to log internally the debug_msg
     * & the payload BUT it GUARANTEES in production mode, that debug_msg
     * will not LEAK! Otherwise, the debug_msg will be used for the response as well.
     * 
     * It works like an ASSERTION !
     * 
     * @param condition If falsey, the enpoint is aborted (The error is thrown)!
     * @param status The HTTP error code you want to throw.
     * @param debug_msg The debug message for the response & the internal logging.
     * @param payload A payload object for the internal logging.
     * @param runBeforeAbort User defined callback that runs before the abortion happens.
     *
     * @returns The condition value.
     */
    vampifyAbort<T>(condition: T , status: number, debug_msg: string, payload: any, runBeforeAbort: ()=> Promise<void>): Promise<T>;


    /**
     * Aborts the endpoint by throwing a @fastify/sensible HTTP error.
     * 
     * This function uses fastify.log() to log internally the debug_msg
     * & the payload BUT it GUARANTEES in production mode, that debug_msg
     * will not LEAK! Otherwise, the debug_msg will be used for the response as well.
     * 
     * It works like an ASSERTION !
     * 
     * @param condition If falsey, the enpoint is aborted (The error is thrown)!
     * @param status The HTTP error code you want to throw.
     * @param debug_msg The debug message for the response & the internal logging.
     * @param payload A payload object for the internal logging.
     * @param runBeforeAbort User defined callback that runs before the abortion happens.
     *
     * @returns The condition value.
     */
    vampifyAbort<T>(condition: T , status: number, debug_msg: string, payload?: any, runBeforeAbort?: ()=> void): T;
  }
}


export default vampifyUtilitiesPlugin;
