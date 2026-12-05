import { Clock, Config, Data, Duration, Effect, Layer, Option, Redacted, Schema as S } from "effect"
import { AiError, type Decision, DecisionModel } from "effect/ai"
import { Headers, HttpClient, type HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http"

export const defaultModel = "gemini-decision-1"
export const defaultApiUrl = "https://generativelanguage.googleapis.com/v1beta/decisions"

export class MissingGeminiApiKeyError extends Data.TaggedError("MissingGeminiApiKeyError")<{}> {
  override get message() {
    return "GEMINI_API_KEY is not set. When traits.ts is absent or selects Gemini as the decision provider, Traits uses the Gemini decision model and reads its key from the process environment only. Provide it from the Keychain item gemini-api-key through Varlock (varlock run -- traits ...), or set it in the caller's environment."
  }
}

const ChoiceAnswer = S.Struct({
  type: S.Literal("choice"),
  choice: S.String,
  probabilities: S.Record(S.String, S.Finite),
  confidence: S.optional(S.Finite)
})

const ScoreAnswer = S.Struct({
  type: S.Literal("score"),
  score: S.Finite,
  probabilities: S.Record(S.String, S.Finite),
  confidence: S.optional(S.Finite),
  legend: S.optional(S.Record(S.String, S.Json))
})

const NoulAnswer = S.Struct({
  type: S.Literal("noul"),
  noul: S.Finite,
  confidence: S.optional(S.Finite)
})

const DecisionsUsage = S.Struct({
  total_input_tokens: S.optional(S.Finite),
  total_output_tokens: S.optional(S.Finite),
  input_tokens: S.optional(S.Finite),
  output_tokens: S.optional(S.Finite)
})

const DecisionsResponse = S.Struct({
  answers: S.Record(S.String, S.Union([ChoiceAnswer, ScoreAnswer, NoulAnswer])),
  usage: S.optional(DecisionsUsage)
})

const ErrorDetail = S.Struct({
  message: S.optional(S.String),
  status: S.optional(S.String),
  code: S.optional(S.Union([S.String, S.Finite]))
})

const ErrorBody = S.Struct({
  error: S.optional(ErrorDetail),
  message: S.optional(S.String),
  status: S.optional(S.String),
  code: S.optional(S.Union([S.String, S.Finite]))
})

const decodeErrorBody = S.decodeUnknownOption(ErrorBody)
const decodeResponse = HttpClientResponse.schemaBodyJson(DecisionsResponse)

const redactedHeaderNames = ["authorization", "cookie", "set-cookie", "x-api-key", "x-goog-api-key"] as const

const redactHeaders = (headers: Headers.Headers): Record<string, string> => {
  const redacted = Headers.redact(headers, redactedHeaderNames)
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(redacted)) {
    out[key] = Redacted.isRedacted(value) ? "<redacted>" : value
  }
  return out
}

const requestDetails = (request: HttpClientRequest.HttpClientRequest) => ({
  method: request.method,
  url: request.url,
  urlParams: Array.from(request.urlParams),
  hash: Option.getOrUndefined(request.hash),
  headers: redactHeaders(request.headers)
})

const retryAfter = (headers: Headers.Headers, nowMillis: number) => {
  const msRaw = headers["retry-after-ms"]
  if (msRaw !== undefined) {
    const ms = Number(msRaw)
    if (Number.isFinite(ms) && ms >= 0) return Duration.millis(ms)
  }
  const raw = headers["retry-after"]
  if (raw === undefined || raw.trim() === "") return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds >= 0) return Duration.seconds(seconds)
  const date = Date.parse(raw)
  return Number.isNaN(date) ? undefined : Duration.millis(Math.max(0, date - nowMillis))
}

const mapSchemaError = (error: S.SchemaError) =>
  AiError.make({
    module: "GeminiDecisionModel",
    method: "decide",
    reason: AiError.InvalidOutputError.fromSchemaError(error)
  })

const mapHttpClientError = Effect.fnUntraced(function* (error: HttpClientError.HttpClientError) {
  const source = error.reason
  let reason: AiError.AiErrorReason
  switch (source._tag) {
    case "TransportError":
    case "EncodeError":
    case "InvalidUrlError":
      reason = AiError.NetworkError.make({
        reason: source._tag,
        description: source.description,
        request: requestDetails(source.request)
      })
      break
    case "DecodeError":
    case "EmptyBodyError":
      reason = AiError.InvalidOutputError.make({
        description: source.description ?? "Failed to decode Gemini decision response"
      })
      break
    case "StatusCodeError": {
      const { request, response } = source
      const body = yield* response.text.pipe(Effect.orElseSucceed(() => source.description))
      const parsed = yield* Effect.try(() => JSON.parse(body ?? "")).pipe(Effect.orElseSucceed(() => undefined))
      const details = Option.getOrUndefined(decodeErrorBody(parsed))
      const message = details?.error?.message ?? details?.message
      const errorCode = details?.error?.code ?? details?.code
      const errorType = details?.error?.status ?? details?.status
      const requestId = response.headers["x-request-id"]
      const http = {
        request: requestDetails(request),
        response: {
          status: response.status,
          headers: redactHeaders(response.headers)
        },
        body
      }
      const description = AiError.buildErrorDescription({
        status: response.status,
        method: request.method,
        url: request.url,
        body,
        message,
        errorCode,
        errorType,
        requestId
      })
      if (response.status === 429) {
        const nowMillis = yield* Clock.currentTimeMillis
        reason = AiError.RateLimitError.make({
          retryAfter: retryAfter(response.headers, nowMillis),
          http,
          metadata: {
            gemini: {
              requestId: requestId ?? null,
              errorCode: errorCode ?? null,
              errorType: errorType ?? null
            }
          }
        })
      } else if (response.status === 404 || response.status === 422) {
        reason = AiError.InvalidRequestError.make({
          description,
          http
        })
      } else {
        reason = AiError.reasonFromHttpStatus({
          status: response.status,
          description,
          http
        })
      }
      break
    }
  }
  return yield* AiError.make({
    module: "GeminiDecisionModel",
    method: "decide",
    reason
  })
})

const descriptionText = (value: Decision.Description | null): string =>
  typeof value === "string" ? value : value === null ? "" : JSON.stringify(value)

const encodeQuestions = (decisions: Record<string, Decision.Any>) => {
  const questions: Record<string, unknown> = Object.create(null)
  for (const [key, decision] of Object.entries(decisions)) {
    switch (decision._tag) {
      case "Classify": {
        const criteria: Record<string, string> = Object.create(null)
        for (const [label, description] of Object.entries(decision.criteria)) {
          criteria[label] = descriptionText(description)
        }
        questions[key] = {
          type: "choice",
          instructions: descriptionText(decision.instructions),
          criteria
        }
        break
      }
      case "Rate":
        questions[key] = {
          type: "score",
          instructions: descriptionText(decision.instructions),
          criteria: decision.criteria.map((level) => descriptionText(level.description))
        }
        break
      case "Probability":
        questions[key] = {
          type: "noul",
          instructions: descriptionText(decision.instructions),
          ...(decision.criteria === undefined
            ? {}
            : {
                criteria: {
                  false: descriptionText(decision.criteria.false),
                  true: descriptionText(decision.criteria.true)
                }
              })
        }
        break
    }
  }
  return questions
}

const decodeAnswers = (decisions: Record<string, Decision.Any>, response: typeof DecisionsResponse.Type) => {
  const answers: Record<string, DecisionModel.ProviderAnswer> = Object.create(null)
  for (const [key, decision] of Object.entries(decisions)) {
    const answer = response.answers[key]
    switch (answer?.type) {
      case "choice":
        answers[key] = {
          _tag: "Classify",
          label: answer.choice,
          probabilities: answer.probabilities,
          ...(answer.confidence === undefined ? {} : { confidence: answer.confidence })
        }
        break
      case "score": {
        const levels = decision._tag === "Rate" ? decision.criteria : []
        const probabilities: Record<string, number> = Object.create(null)
        for (let index = 0; index < levels.length; index++) {
          const level = levels[index]
          const probability = answer.probabilities[String(index)]
          if (level !== undefined && probability !== undefined) {
            probabilities[level.label] = probability
          }
        }
        answers[key] = {
          _tag: "Rate",
          rating: answer.score,
          probabilities,
          ...(answer.confidence === undefined ? {} : { confidence: answer.confidence })
        }
        break
      }
      case "noul":
        answers[key] = {
          _tag: "Probability",
          probability: answer.noul
        }
        break
    }
  }
  return answers
}

export interface GeminiDecisionModelOptions {
  readonly model: string
  readonly apiKey: Redacted.Redacted<string>
  readonly apiUrl?: string | undefined
}

export const make = Effect.fnUntraced(function* (options: GeminiDecisionModelOptions) {
  const baseClient = yield* HttpClient.HttpClient
  const apiUrl = options.apiUrl ?? defaultApiUrl
  const client = baseClient.pipe(
    HttpClient.mapRequest((request) =>
      request.pipe(
        HttpClientRequest.setHeader("x-goog-api-key", Redacted.value(options.apiKey)),
        HttpClientRequest.acceptJson
      )
    ),
    HttpClient.filterStatusOk
  )
  return yield* DecisionModel.make({
    probabilityPrecision: 2,
    decide: Effect.fnUntraced(function* ({ state, decisions }) {
      const request = yield* HttpClientRequest.bodyJson(HttpClientRequest.post(apiUrl), {
        model: options.model,
        input: JSON.stringify({ state }),
        questions: encodeQuestions(decisions)
      }).pipe(
        Effect.mapError((error) =>
          AiError.make({
            module: "GeminiDecisionModel",
            method: "decide",
            reason: AiError.InvalidRequestError.make({
              description: String(error)
            })
          })
        )
      )
      const response = yield* client.execute(request).pipe(
        Effect.flatMap(decodeResponse),
        Effect.catchTags({
          HttpClientError: (error) => mapHttpClientError(error),
          SchemaError: (error) => Effect.fail(mapSchemaError(error))
        })
      )
      return {
        answers: decodeAnswers(decisions, response),
        usage: {
          inputTokens: response.usage?.total_input_tokens ?? response.usage?.input_tokens,
          outputTokens: response.usage?.total_output_tokens ?? response.usage?.output_tokens
        }
      }
    })
  })
})

export const layer = (options: GeminiDecisionModelOptions) => Layer.effect(DecisionModel.DecisionModel, make(options))

export const layerConfig = (options: { readonly model: string; readonly apiUrl?: string | undefined }) =>
  Effect.gen(function* () {
    const apiKey = yield* Config.Redacted("GEMINI_API_KEY").pipe(Effect.mapError(() => new MissingGeminiApiKeyError()))
    return layer({ model: options.model, apiKey, apiUrl: options.apiUrl })
  }).pipe(Layer.unwrap)
