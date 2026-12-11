import type { ExtensionContext, AgentToolUpdateCallback } from "@earendil-works/pi-coding-agent";
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { getAuth, mergeRequestHeaders } from "./auth.ts";
import { readSseEvents } from "./sse.ts";
import { deriveSources, pushNativeSearchEvent, sanitizeSearchResults, titleFromUrl } from "./results.ts";
import type { NativeSearchCallDetail, SearchResultDetail, StreamResult } from "./types.ts";

const DEFAULT_BASE_URL = "https://api.xiaomimimo.com/v1";
const XIAOMI_SEARCH_TOOL = {
    type: "web_search",
    max_keyword: 3,
    force_search: true,
    limit: 5,
};

async function xiaomiError(response: Response): Promise<Error> {
    const text = await response.text().catch(() => "");
    let message = "";
    try {
        message = JSON.parse(text)?.error?.message || "";
    } catch {
        // Fall back to the raw body below.
    }
    const detail = message || text.trim() || response.statusText;

    if (response.status === 401) {
        return new Error(`Xiaomi MiMo authentication failed (401): ${detail}. Run /login in pi and select Xiaomi, or check XIAOMI_API_KEY / XIAOMI_TOKEN_PLAN_*_API_KEY.`);
    }
    if (/web_search|plugin|插件/i.test(detail)) {
        return new Error(`Xiaomi MiMo web_search error (${response.status}): ${detail}. Enable the Web Search plugin in the MiMo console (Console -> Plugin Management); note the toggle has a ~5 minute cache.`);
    }
    return new Error(`Xiaomi MiMo web_search error (${response.status}): ${detail}`);
}

export async function callXiaomiStream(
    ctx: ExtensionContext,
    model: Model<Api>,
    prompt: string,
    onUpdate?: AgentToolUpdateCallback,
    signal?: AbortSignal,
    thinkingLevel?: ModelThinkingLevel,
): Promise<StreamResult> {
    const auth = await getAuth(ctx, model);
    if (!auth.ok) {
        throw new Error(auth.error || "Failed to get API key and headers");
    }

    const headers = mergeRequestHeaders({
        "Content-Type": "application/json",
        "Accept": "text/event-stream",
    }, model.headers, auth.headers);
    const hasAuth = Object.entries(headers).some(([name, value]) =>
        value && ["authorization", "x-api-key"].includes(name.toLowerCase()));
    if (!hasAuth && auth.apiKey) headers.Authorization = `Bearer ${auth.apiKey}`;
    if (!hasAuth && !auth.apiKey) {
        throw new Error("No Xiaomi MiMo API key found. Run /login in pi and select Xiaomi, or set XIAOMI_API_KEY (or XIAOMI_TOKEN_PLAN_*_API_KEY).");
    }

    onUpdate?.({
        content: [{ type: "text", text: "Searching the web with Xiaomi MiMo..." }],
        details: { streaming: true, searching: true },
    });

    const url = `${(auth.baseUrl || model.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "")}/chat/completions`;
    const response = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
            model: model.id,
            messages: [{ role: "user", content: prompt }],
            tools: [XIAOMI_SEARCH_TOOL],
            tool_choice: "auto",
            thinking: { type: thinkingLevel && thinkingLevel !== "off" ? "enabled" : "disabled" },
            stream: true,
            // Required for MiMo to include `web_search_usage` in the final SSE chunk.
            stream_options: { include_usage: true },
        }),
        signal,
    });
    if (!response.ok) throw await xiaomiError(response);

    let accumulatedText = "";
    let webSearchUsage: any;
    const citations: SearchResultDetail[] = [];
    const rawUrls: string[] = [];
    const nativeSearchEvents: string[] = [];

    const collectAnnotations = (value: any) => {
        if (!Array.isArray(value)) return;
        for (const annotation of value) {
            const nested = annotation?.url_citation || annotation?.urlCitation;
            const source = nested || annotation;
            const citationUrl = source?.url;
            if (!citationUrl || typeof citationUrl !== "string") continue;
            if (annotation?.type && annotation.type !== "url_citation" && !nested) continue;
            rawUrls.push(citationUrl);
            citations.push({
                title: source.title || titleFromUrl(citationUrl),
                url: citationUrl,
                citedText: typeof source.summary === "string" ? source.summary : undefined,
                pageAge: source.publish_time || source.publishTime || undefined,
                source: "xiaomi.url_citation",
                type: "citation",
                raw: annotation,
            });
            pushNativeSearchEvent(nativeSearchEvents, "xiaomi.url_citation");
        }
    };

    await readSseEvents(response, signal, ({ data: chunk }) => {
        if (chunk?.error) {
            throw new Error(chunk.error.message || JSON.stringify(chunk.error));
        }

        let textAppended = false;
        for (const choice of chunk?.choices || []) {
            const delta = choice.delta || {};
            if (typeof delta.content === "string" && delta.content) {
                accumulatedText += delta.content;
                textAppended = true;
            }
            collectAnnotations(delta.annotations);
            collectAnnotations(choice.message?.annotations);
        }

        if (chunk?.usage?.web_search_usage) {
            webSearchUsage = chunk.usage.web_search_usage;
            pushNativeSearchEvent(nativeSearchEvents, "xiaomi.web_search");
        }

        if (textAppended) {
            onUpdate?.({
                content: [{ type: "text", text: accumulatedText }],
                details: { streaming: true },
            });
        }
    });

    const sanitizedCitations = sanitizeSearchResults(citations);
    const nativeSearchCalls: NativeSearchCallDetail[] = citations.length || webSearchUsage ? [{
        provider: "xiaomi",
        status: "completed",
        actionType: "web_search",
        urls: [...new Set(rawUrls)],
        raw: { web_search_usage: webSearchUsage },
    }] : [];

    return {
        text: accumulatedText || "No answer available.",
        sources: deriveSources(sanitizedCitations),
        providerKind: "xiaomi",
        nativeSearchUsed: nativeSearchEvents.length > 0,
        nativeSearchEvents,
        nativeSearchCalls,
        searchQueries: [],
        searchResults: sanitizedCitations,
        citations: sanitizedCitations,
    };
}
