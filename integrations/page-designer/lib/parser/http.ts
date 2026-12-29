// HTTP service-call parser. Merges the new-format (httpRequests.userDefined)
// and the legacy flat `http` array into a single PageHttpRequest[] list,
// preserving order and tagging the source bucket for round-trip serialization.

import type {
  PageHttpInputBinding,
  PageHttpRequest,
  PageHttpSuccessMapping,
} from "../types/common";
import type { RawConfiguration, RawHttpRequestItem } from "../types/wire";

/** The AD method id in an `/rest/api/automation/chain/execute/<id>` URL. */
function cleanAdId(url: string): string | null {
  const match = url.match(/\/rest\/api\/automation\/chain\/execute\/([a-zA-Z0-9-]+)/);
  return match?.[1] ?? null;
}

function stripBindingWrapper(expr: string | null | undefined): string | null {
  if (!expr) return null;
  const match = expr.match(/\{%([^%]+)%\}/);
  return match?.[1] ?? null;
}

/** The name a handler target or trigger refers to: `{%x%}`, `this.x`, `pageContext.x`, `${this.x}` → `x`. */
function targetName(target: string): string {
  const inner = stripBindingWrapper(target) ?? target.match(/^\s*\$\{(.+)\}\s*$/)?.[1] ?? target;
  return inner.trim().replace(/^(?:this|pageContext)\??\./, "");
}

function parseOne(
  item: RawHttpRequestItem,
  index: number,
  source: "generated" | "userDefined" | "legacy",
): PageHttpRequest {
  const sc = item.meta?.serviceCall;
  const url = item.request?.url;

  const inputBindings: PageHttpInputBinding[] = [];
  if (Array.isArray(sc?.inputState)) {
    for (const input of sc!.inputState!) {
      if (typeof input?.fieldCode === "string") {
        inputBindings.push({
          fieldCode: input.fieldCode,
          isBinding: input.isBinding === true,
          bindingVariable: typeof input.bindingVariable === "string" ? input.bindingVariable : null,
          value: input.value,
        });
      }
    }
  }

  const successMappings: PageHttpSuccessMapping[] = [];
  if (Array.isArray(item.handler?.success)) {
    for (const entry of item.handler!.success!) {
      if (Array.isArray(entry) && entry.length >= 2) {
        const [target, expr] = entry as [string, string];
        successMappings.push({ variable: typeof target === "string" ? targetName(target) : target, expression: expr });
      }
    }
  }
  // Newer calls assign the response in `handler.data`: "{%x%} = $event?.['key']".
  const data = (item.handler as { data?: unknown } | undefined)?.data;
  for (const entry of Array.isArray(data) ? data : [data]) {
    const assign = typeof entry === "string" ? entry.match(/^\s*(\{%[^%]+%\}|[\w$.]+)\s*=(?![=>])\s*([\s\S]*)$/) : null;
    if (assign) successMappings.push({ variable: targetName(assign[1]!), expression: assign[2]! });
  }

  const eventMeta = sc?.eventMeta ?? null;

  return {
    index,
    label: sc?.label ?? "(unnamed)",
    callId: sc?.callId ?? null,
    serviceId: typeof sc?.serviceId === "number" ? sc.serviceId : null,
    serviceUuid: sc?.serviceUuid ?? null,
    adId: url ? cleanAdId(url) : null,
    method: item.request?.method ?? null,
    url: url ?? null,
    triggers: Array.isArray(item.trigger)
      ? item.trigger.map(targetName)
      : [],
    triggerFilter: item.triggerFilter ?? null,
    inputBindings,
    successMappings,
    errorHandler: Array.isArray(item.handler?.error) ? item.handler!.error! : [],
    inProgressVar: item.handler?.inProgress ? targetName(item.handler.inProgress) : null,
    responseTransformSpec: item.responseTransformSpec ?? null,
    hasEventMeta: eventMeta !== null && eventMeta !== undefined,
    eventMetaEmpty: eventMeta !== null && eventMeta !== undefined && Object.keys(eventMeta).length === 0,
    eventMeta: eventMeta ?? null,
    requestBody: item.request?.body ?? null,
    source,
    raw: item,
  };
}

export function parseHttpRequests(config: RawConfiguration): PageHttpRequest[] {
  const items: PageHttpRequest[] = [];
  let index = 1;

  const generated = config.httpRequests?.generated ?? [];
  if (Array.isArray(generated)) {
    for (const item of generated) items.push(parseOne(item, index++, "generated"));
  }

  const userDefined = config.httpRequests?.userDefined ?? [];
  if (Array.isArray(userDefined)) {
    for (const item of userDefined) items.push(parseOne(item, index++, "userDefined"));
  }

  if (Array.isArray(config.http)) {
    for (const item of config.http) items.push(parseOne(item, index++, "legacy"));
  }

  return items;
}
