import type { IncomingMessage, ServerResponse } from "node:http";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  createFixedWindowRateLimiter,
  isRequestBodyLimitError,
  resolveRequestClientIp,
} from "openclaw/plugin-sdk/webhook-ingress";
import {
  createWebhookInFlightLimiter,
  sendHttpRequestRejection,
} from "openclaw/plugin-sdk/webhook-request-guards";
import { assertSmsCredentialOwnerAvailable } from "./credential-availability.js";
import {
  createSmsDeliveryRecorder,
  isSignalWireDeliveryStatusForm,
  isTwilioDeliveryStatusForm,
  type SmsDeliveryRecorder,
} from "./delivery-observations.js";
import {
  describeSignalWireCallbackStatus,
  isSignalWireInboundStatus,
  parseSignalWireInboundForm,
  readSignalWireWebhookForm,
  resolveSignalWireWebhookRoute,
  SIGNALWIRE_SIGNATURE_HEADER,
  SignalWireWebhookFormError,
  type SignalWireWebhookRoute,
  verifySignalWireSignature,
} from "./signalwire-webhook.js";
import { isSameSignalWireProject } from "./signalwire.js";
import {
  readTwilioWebhookForm,
  respondTwiml,
  resolveTwilioInboundSender,
  resolveTwilioMessageSid,
  resolveTwilioWebhookSignatureUrl,
  TWIML_CONTENT_TYPE,
  verifyTwilioSignature,
} from "./twilio.js";
import type { ResolvedSmsAccount } from "./types.js";

const INVALID_REQUEST_MAX_REQUESTS = 300;
const PRE_AUTH_MAX_IN_FLIGHT = 64;
const PRE_AUTH_MAX_IN_FLIGHT_PER_CLIENT = 16;
const INBOUND_DISPATCH_MAX_REQUESTS = 30;
const DELIVERY_CALLBACK_MAX_REQUESTS = 3_000;
const DELIVERY_CALLBACK_WINDOW_MS = 60_000;
const SMS_WEBHOOK_ACCEPTED_HEADER = "x-openclaw-delivery-accepted";
const SMS_WEBHOOK_ACCEPTED_VALUE = "durable";

const invalidRequestRateLimiter = createFixedWindowRateLimiter({
  maxRequests: INVALID_REQUEST_MAX_REQUESTS,
  windowMs: 60_000,
  maxTrackedKeys: 5_000,
});
const inboundDispatchRateLimiter = createFixedWindowRateLimiter({
  maxRequests: INBOUND_DISPATCH_MAX_REQUESTS,
  windowMs: 60_000,
  maxTrackedKeys: 5_000,
});
const VALIDATED_INBOUND_AGGREGATE_MAX_REQUESTS = 300;
const validatedInboundAggregateRateLimiter = createFixedWindowRateLimiter({
  maxRequests: VALIDATED_INBOUND_AGGREGATE_MAX_REQUESTS,
  windowMs: 60_000,
  maxTrackedKeys: 1_000,
});

type SmsWebhookLog = {
  info?: (message: string) => void;
  warn?: (message: string) => void;
  error?: (message: string) => void;
};

export type SmsWebhookHandlerParams = {
  cfg: OpenClawConfig;
  account: ResolvedSmsAccount;
  ingress: {
    enqueue: (form: Record<string, string>) => Promise<{ duplicate: boolean }>;
  };
  delivery?: SmsDeliveryRecorder;
  log?: SmsWebhookLog;
};

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) {
    return value[0];
  }
  return value;
}

function resolvedClientAddress(params: { cfg: OpenClawConfig; req: IncomingMessage }): string {
  return (
    resolveRequestClientIp(
      params.req,
      params.cfg.gateway?.trustedProxies,
      params.cfg.gateway?.allowRealIpFallback === true,
    ) ??
    params.req.socket?.remoteAddress ??
    "unknown"
  );
}

function rateLimitKey(params: { account: ResolvedSmsAccount; subject: string }): string {
  return `${params.account.accountId}:${params.account.webhookPath}:${params.subject}`;
}

function accountRouteRateLimitKey(account: ResolvedSmsAccount): string {
  return `${account.accountId}:${account.webhookPath}`;
}

function rejectInvalidRequestRateLimit(params: {
  key: string;
  log?: SmsWebhookLog;
  res: ServerResponse;
}): true {
  params.log?.warn?.(`SMS webhook invalid-request rate limit exceeded for ${params.key}`);
  respondTwiml(params.res, 429, "Rate limit exceeded");
  return true;
}

export function createSmsWebhookHandler(params: SmsWebhookHandlerParams) {
  let deliveryRecorder = params.delivery;
  const preAuthInFlightLimiter = createWebhookInFlightLimiter({
    maxInFlightPerKey: PRE_AUTH_MAX_IN_FLIGHT,
    maxTrackedKeys: 1,
  });
  const preAuthInFlightKey = accountRouteRateLimitKey(params.account);
  const clientInFlightLimiter = createWebhookInFlightLimiter({
    maxInFlightPerKey: PRE_AUTH_MAX_IN_FLIGHT_PER_CLIENT,
    maxTrackedKeys: PRE_AUTH_MAX_IN_FLIGHT,
  });
  const deliveryCallbackRateLimiter = createFixedWindowRateLimiter({
    maxRequests: DELIVERY_CALLBACK_MAX_REQUESTS,
    windowMs: DELIVERY_CALLBACK_WINDOW_MS,
    maxTrackedKeys: 1,
  });
  const deliveryCallbackKey = accountRouteRateLimitKey(params.account);

  function logDeliveryVerdict(verdict: Awaited<ReturnType<SmsDeliveryRecorder["record"]>>) {
    const messageSid = verdict.record.messageSid;
    if (verdict.duplicate) {
      params.log?.info?.(`SMS delivery callback ignored duplicate for message ${messageSid}`);
    } else {
      params.log?.info?.(
        `SMS delivery observation ${verdict.record.status} recorded for message ${messageSid}`,
      );
    }
  }

  async function handleSignalWireRequest(request: {
    form: Record<string, string>;
    kind: SignalWireWebhookRoute["kind"];
    res: ServerResponse;
  }): Promise<true> {
    const { form, res } = request;
    if (request.kind === "status") {
      if (!isSameSignalWireProject(form.AccountSid, params.account.accountSid)) {
        params.log?.warn?.("SMS delivery callback ignored missing or mismatched project");
        respondTwiml(res, 200);
        return true;
      }
      if (deliveryCallbackRateLimiter.isRateLimited(deliveryCallbackKey)) {
        params.log?.warn?.("SMS delivery callback rate limit exceeded");
        respondTwiml(res, 503, "Service unavailable");
        return true;
      }
      if (!isSignalWireDeliveryStatusForm(form)) {
        params.log?.warn?.(
          `SMS delivery callback ignored SignalWire status ${describeSignalWireCallbackStatus(form)}`,
        );
        respondTwiml(res, 200);
        return true;
      }
      deliveryRecorder ??= createSmsDeliveryRecorder();
      const verdict = await deliveryRecorder.record({ account: params.account, form });
      logDeliveryVerdict(verdict);
      res.setHeader(SMS_WEBHOOK_ACCEPTED_HEADER, SMS_WEBHOOK_ACCEPTED_VALUE);
      respondTwiml(res, 200);
      return true;
    }
    if (!isSignalWireInboundStatus(form)) {
      params.log?.warn?.("SMS webhook ignored a SignalWire status form on the inbound route");
      respondTwiml(res, 200);
      return true;
    }
    const parsed = parseSignalWireInboundForm(form, params.account);
    if (!parsed.ok) {
      params.log?.warn?.(`SMS webhook ignored SignalWire message: ${parsed.reason}`);
      respondTwiml(res, 200);
      return true;
    }
    const senderKey = rateLimitKey({ account: params.account, subject: parsed.message.from });
    if (inboundDispatchRateLimiter.isRateLimited(senderKey)) {
      params.log?.warn?.("SMS webhook callback rate limit exceeded");
      respondTwiml(res, 429, "Rate limit exceeded");
      return true;
    }
    const aggregateKey = accountRouteRateLimitKey(params.account);
    if (validatedInboundAggregateRateLimiter.isRateLimited(aggregateKey)) {
      params.log?.warn?.(`SMS webhook aggregate rate limit exceeded for ${aggregateKey}`);
      respondTwiml(res, 429, "Rate limit exceeded");
      return true;
    }
    const verdict = await params.ingress.enqueue(form);
    if (verdict.duplicate) {
      params.log?.warn?.(`SMS webhook ignored replayed message ${parsed.message.messageSid}`);
    }
    res.setHeader(SMS_WEBHOOK_ACCEPTED_HEADER, SMS_WEBHOOK_ACCEPTED_VALUE);
    respondTwiml(res, 200);
    return true;
  }

  return async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== "POST") {
      respondTwiml(res, 405, "Method not allowed");
      return true;
    }
    const clientAddress = resolvedClientAddress({ cfg: params.cfg, req });
    const clientAddressKey = rateLimitKey({ account: params.account, subject: clientAddress });
    const invalidRequestRateLimited = invalidRequestRateLimiter.isRateLimited(clientAddressKey);

    const routeAdmitted = preAuthInFlightLimiter.tryAcquire(preAuthInFlightKey);
    if (!routeAdmitted || !clientInFlightLimiter.tryAcquire(clientAddressKey)) {
      if (routeAdmitted) {
        preAuthInFlightLimiter.release(preAuthInFlightKey);
      }
      params.log?.warn?.("SMS webhook pre-authentication concurrency limit exceeded");
      await sendHttpRequestRejection(req, res, 429, "Rate limit exceeded", TWIML_CONTENT_TYPE);
      return true;
    }

    let form: Record<string, string>;
    let signalWireRoute: SignalWireWebhookRoute | undefined;
    try {
      try {
        form =
          params.account.provider === "signalwire"
            ? await readSignalWireWebhookForm(req)
            : await readTwilioWebhookForm(req);
      } catch (error) {
        if (isRequestBodyLimitError(error, "PAYLOAD_TOO_LARGE")) {
          await sendHttpRequestRejection(req, res, 413, "Payload too large", TWIML_CONTENT_TYPE);
          return true;
        }
        if (isRequestBodyLimitError(error, "REQUEST_BODY_TIMEOUT")) {
          res.setHeader("cache-control", "no-store");
          await sendHttpRequestRejection(
            req,
            res,
            500,
            "Internal Server Error",
            "text/plain; charset=utf-8",
          );
          return true;
        }
        if (error instanceof SignalWireWebhookFormError) {
          if (invalidRequestRateLimited) {
            return rejectInvalidRequestRateLimit({ key: clientAddressKey, log: params.log, res });
          }
          params.log?.warn?.("SMS webhook rejected a malformed SignalWire request");
          respondTwiml(res, 400, "Bad request");
          return true;
        }
        throw error;
      }
      assertSmsCredentialOwnerAvailable(params.account);

      if (params.account.provider === "signalwire") {
        signalWireRoute = resolveSignalWireWebhookRoute(req.url, params.account.publicWebhookUrl);
        const ok =
          signalWireRoute !== undefined &&
          verifySignalWireSignature({
            signature: headerValue(req.headers[SIGNALWIRE_SIGNATURE_HEADER]),
            url: signalWireRoute.url,
            signingKey: params.account.webhookSigningKey,
            form,
          });
        if (!ok) {
          if (invalidRequestRateLimited) {
            return rejectInvalidRequestRateLimit({ key: clientAddressKey, log: params.log, res });
          }
          params.log?.warn?.("SMS webhook rejected invalid SignalWire signature");
          respondTwiml(res, 403, "Invalid signature");
          return true;
        }
      } else if (!params.account.dangerouslyDisableSignatureValidation) {
        const ok = verifyTwilioSignature({
          signature: headerValue(req.headers["x-twilio-signature"]),
          url: resolveTwilioWebhookSignatureUrl({
            req,
            publicWebhookUrl: params.account.publicWebhookUrl,
          }),
          authToken: params.account.authToken,
          form,
        });
        if (!ok) {
          if (invalidRequestRateLimited) {
            return rejectInvalidRequestRateLimit({ key: clientAddressKey, log: params.log, res });
          }
          params.log?.warn?.("SMS webhook rejected invalid Twilio signature");
          respondTwiml(res, 403, "Invalid signature");
          return true;
        }
      }

      if (invalidRequestRateLimited && params.account.dangerouslyDisableSignatureValidation) {
        return rejectInvalidRequestRateLimit({ key: clientAddressKey, log: params.log, res });
      }
    } finally {
      clientInFlightLimiter.release(clientAddressKey);
      preAuthInFlightLimiter.release(preAuthInFlightKey);
    }

    if (signalWireRoute) {
      return await handleSignalWireRequest({ form, kind: signalWireRoute.kind, res });
    }

    if (isTwilioDeliveryStatusForm(form)) {
      if (
        params.account.dangerouslyDisableSignatureValidation &&
        inboundDispatchRateLimiter.isRateLimited(clientAddressKey)
      ) {
        params.log?.warn?.("SMS webhook callback rate limit exceeded");
        respondTwiml(res, 429, "Rate limit exceeded");
        return true;
      }
      const messageSid = resolveTwilioMessageSid(form);
      if (!messageSid) {
        respondTwiml(res, 400, "Missing MessageSid");
        return true;
      }
      const callbackAccountSid = form.AccountSid;
      if (!callbackAccountSid || callbackAccountSid !== params.account.accountSid) {
        params.log?.warn?.(
          `SMS delivery callback ignored missing or mismatched account for message ${messageSid}`,
        );
        respondTwiml(res, 200);
        return true;
      }
      if (deliveryCallbackRateLimiter.isRateLimited(deliveryCallbackKey)) {
        params.log?.warn?.("SMS delivery callback rate limit exceeded");
        respondTwiml(res, 503, "Service unavailable");
        return true;
      }
      deliveryRecorder ??= createSmsDeliveryRecorder();
      const verdict = await deliveryRecorder.record({ account: params.account, form });
      logDeliveryVerdict(verdict);
      res.setHeader(SMS_WEBHOOK_ACCEPTED_HEADER, SMS_WEBHOOK_ACCEPTED_VALUE);
      respondTwiml(res, 200);
      return true;
    }

    const dispatchKey = params.account.dangerouslyDisableSignatureValidation
      ? clientAddressKey
      : rateLimitKey({ account: params.account, subject: resolveTwilioInboundSender(form) });
    if (inboundDispatchRateLimiter.isRateLimited(dispatchKey)) {
      params.log?.warn?.("SMS webhook callback rate limit exceeded");
      respondTwiml(res, 429, "Rate limit exceeded");
      return true;
    }
    if (!params.account.dangerouslyDisableSignatureValidation) {
      const aggregateKey = accountRouteRateLimitKey(params.account);
      if (validatedInboundAggregateRateLimiter.isRateLimited(aggregateKey)) {
        params.log?.warn?.(`SMS webhook aggregate rate limit exceeded for ${aggregateKey}`);
        respondTwiml(res, 429, "Rate limit exceeded");
        return true;
      }
    }
    const messageSid = resolveTwilioMessageSid(form);
    if (!messageSid) {
      respondTwiml(res, 400, "Missing MessageSid");
      return true;
    }
    const verdict = await params.ingress.enqueue(form);
    if (verdict.duplicate) {
      params.log?.warn?.(`SMS webhook ignored replayed message ${messageSid}`);
    }
    res.setHeader(SMS_WEBHOOK_ACCEPTED_HEADER, SMS_WEBHOOK_ACCEPTED_VALUE);
    respondTwiml(res, 200);
    return true;
  };
}
