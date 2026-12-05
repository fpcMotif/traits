import { expect, it } from "@effect/vitest"
import { ConfigProvider, Effect, Layer, Redacted, Result, Schema as S } from "effect"
import { AiError, Decision, DecisionModel } from "effect/ai"
import { HttpClient, HttpClientResponse } from "effect/http"

import * as GeminiDecisionModel from "../GeminiDecisionModel.ts"
import * as TraitsConfig from "../TraitsConfig.ts"

const stubClient = (
  handler: (request: {
    readonly method: string
    readonly url: string
    readonly headers: Readonly<Record<string, string>>
    readonly body: unknown
  }) => { readonly status: number; readonly body: unknown; readonly headers?: Readonly<Record<string, string>> }
) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const bodyText = request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : ""
        const parsedBody = bodyText === "" ? undefined : JSON.parse(bodyText)
        const reply = handler({
          method: request.method,
          url: request.url,
          headers: request.headers,
          body: parsedBody
        })
        return HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify(reply.body), {
            status: reply.status,
            headers: { "content-type": "application/json", ...reply.headers }
          })
        )
      })
    )
  )

it.effect(
  "sends choice, score, and noul questions to the Gemini Decisions endpoint and decodes answers",
  Effect.fnUntraced(function* () {
    const calls: Array<{
      readonly method: string
      readonly url: string
      readonly headers: Readonly<Record<string, string>>
      readonly body: unknown
    }> = []
    const clientLayer = stubClient((request) => {
      calls.push(request)
      return {
        status: 200,
        body: {
          answers: {
            triage: {
              type: "choice",
              choice: "violation",
              probabilities: { compliant: 0.05, violation: 0.9, "not-applicable": 0.03, inconclusive: 0.02 },
              confidence: 0.9
            },
            severity: {
              type: "score",
              score: 1.8,
              probabilities: { "0": 0.05, "1": 0.1, "2": 0.85 },
              confidence: 0.85
            },
            urgent: {
              type: "noul",
              noul: 0.92,
              confidence: 0.92
            }
          },
          usage: { total_input_tokens: 120, total_output_tokens: 0 }
        }
      }
    })
    const definition = Decision.make({
      input: S.Struct({ source: S.Struct({ text: S.String }) }),
      decisions: {
        triage: Decision.classify({
          instructions: "Assess compliance.",
          criteria: {
            compliant: "Abides by the rule.",
            violation: "Violates the rule.",
            "not-applicable": "Rule does not apply.",
            inconclusive: "Unclear."
          }
        }),
        severity: Decision.rate({
          instructions: "Rate severity.",
          criteria: [
            { label: "low", description: "Minor issue." },
            { label: "medium", description: "Moderate issue." },
            { label: "high", description: "Critical issue." }
          ]
        }),
        urgent: Decision.probability({
          instructions: "Needs immediate fix?",
          criteria: { false: "Can wait.", true: "Fix immediately." }
        })
      }
    })
    const modelLayer = GeminiDecisionModel.layer({
      model: GeminiDecisionModel.defaultModel,
      apiKey: Redacted.make("secret-gemini-key")
    }).pipe(Layer.provide(clientLayer))
    const result = yield* DecisionModel.decide(definition, {
      input: { source: { text: "fetch(url)" } }
    }).pipe(Effect.provide(modelLayer))

    expect(calls).toHaveLength(1)
    expect(calls[0]?.method).toBe("POST")
    expect(calls[0]?.url).toBe(GeminiDecisionModel.defaultApiUrl)
    expect(calls[0]?.headers["x-goog-api-key"]).toBe("secret-gemini-key")
    expect(calls[0]?.body).toEqual({
      model: "gemini-decision-1",
      input: JSON.stringify({ state: { source: { text: "fetch(url)" } } }),
      questions: {
        triage: {
          type: "choice",
          instructions: "Assess compliance.",
          criteria: {
            compliant: "Abides by the rule.",
            violation: "Violates the rule.",
            "not-applicable": "Rule does not apply.",
            inconclusive: "Unclear."
          }
        },
        severity: {
          type: "score",
          instructions: "Rate severity.",
          criteria: ["Minor issue.", "Moderate issue.", "Critical issue."]
        },
        urgent: {
          type: "noul",
          instructions: "Needs immediate fix?",
          criteria: { false: "Can wait.", true: "Fix immediately." }
        }
      }
    })
    expect(result.answers.triage).toEqual({
      label: "violation",
      probabilities: { compliant: 0.05, violation: 0.9, "not-applicable": 0.03, inconclusive: 0.02 },
      confidence: 0.9
    })
    expect(result.answers.severity).toEqual({
      rating: 1.8,
      label: "high",
      probabilities: { low: 0.05, medium: 0.1, high: 0.85 },
      confidence: 0.85
    })
    expect(result.answers.urgent).toEqual({ probability: 0.92 })
    expect(result.usage).toMatchObject({ inputTokens: 120, outputTokens: 0 })
  })
)

it.effect(
  "fails with MissingGeminiApiKeyError when GEMINI_API_KEY is absent",
  Effect.fnUntraced(function* () {
    const clientLayer = stubClient(() => ({ status: 200, body: {} }))
    const layer = GeminiDecisionModel.layerConfig({ model: GeminiDecisionModel.defaultModel }).pipe(
      Layer.provide(clientLayer),
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({})))
    )
    const outcome = yield* Effect.result(
      DecisionModel.decide(
        Decision.make({
          input: S.String,
          decisions: {
            ok: Decision.probability({ instructions: "Valid?" })
          }
        }),
        { input: "code" }
      ).pipe(Effect.provide(layer))
    )
    expect(Result.isFailure(outcome)).toBe(true)
    if (Result.isFailure(outcome)) {
      expect(outcome.failure).toBeInstanceOf(GeminiDecisionModel.MissingGeminiApiKeyError)
      expect(outcome.failure.message).toContain("GEMINI_API_KEY")
      expect(outcome.failure.message).toContain("gemini-api-key")
    }
  })
)

it.effect(
  "maps HTTP status errors to AiError without leaking x-goog-api-key",
  Effect.fnUntraced(function* () {
    const secret = "gemini-secret-do-not-leak"
    const clientLayer = stubClient(() => ({
      status: 401,
      body: { error: { code: 401, message: "API key not valid.", status: "UNAUTHENTICATED" } }
    }))
    const modelLayer = GeminiDecisionModel.layer({
      model: GeminiDecisionModel.defaultModel,
      apiKey: Redacted.make(secret)
    }).pipe(Layer.provide(clientLayer))
    const outcome = yield* Effect.result(
      DecisionModel.decide(
        Decision.make({
          input: S.String,
          decisions: {
            ok: Decision.probability({ instructions: "Valid?" })
          }
        }),
        { input: "code" }
      ).pipe(Effect.provide(modelLayer))
    )
    expect(Result.isFailure(outcome)).toBe(true)
    if (Result.isFailure(outcome)) {
      expect(AiError.isAiError(outcome.failure)).toBe(true)
      expect(outcome.failure.reason._tag).toBe("AuthenticationError")
      expect(outcome.failure.message).toContain("API key not valid.")
      expect(JSON.stringify(outcome.failure)).not.toContain(secret)
    }
  })
)

it.effect("resolves jev by default and switches to gemini via provider or gemini- model prefix", () =>
  Effect.sync(() => {
    expect(TraitsConfig.resolveDecisionSelection({})).toEqual({ provider: "jev", model: "jev-latest" })
    expect(TraitsConfig.resolveDecisionSelection({ provider: "gemini" })).toEqual({
      provider: "gemini",
      model: "gemini-decision-1"
    })
    expect(TraitsConfig.resolveDecisionSelection({ model: "gemini-decision-1" })).toEqual({
      provider: "gemini",
      model: "gemini-decision-1"
    })
    expect(TraitsConfig.resolveDecisionSelection({ provider: "jev", model: "jev-1.13.0" })).toEqual({
      provider: "jev",
      model: "jev-1.13.0"
    })
  })
)
