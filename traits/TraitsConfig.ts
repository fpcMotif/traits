import { TypeSafeClient, TypeSafeDecisionModel } from "@effect/ai-typesafe"
import type { NodeServices } from "@effect/platform-node"
import { Array, Config, Data, Effect, FileSystem, Layer, Option, Path, pipe, Schema as S, Semaphore } from "effect"
import { DecisionModel, LanguageModel } from "effect/ai"
import { HttpClient } from "effect/http"

import { getWorktreeRoot } from "./_util/Git.ts"
import * as GeminiDecisionModel from "./GeminiDecisionModel.ts"
import { TraitsContext } from "./TraitsContext.ts"

export const DecisionProvider = S.Literals(["jev", "gemini"])
export type DecisionProvider = typeof DecisionProvider.Type

export const defaultProvider: DecisionProvider = "jev"
export const defaultModel = "jev-latest"
export const defaultGeminiModel = GeminiDecisionModel.defaultModel

export const resolveDecisionSelection = (options: {
  readonly provider?: DecisionProvider | undefined
  readonly model?: string | undefined
}): { readonly provider: DecisionProvider; readonly model: string } => {
  if (options.provider === "gemini") {
    return { provider: "gemini", model: options.model ?? defaultGeminiModel }
  }
  if (options.provider === "jev") {
    return { provider: "jev", model: options.model ?? defaultModel }
  }
  if (options.model !== undefined && options.model.startsWith("gemini-")) {
    return { provider: "gemini", model: options.model }
  }
  return { provider: defaultProvider, model: options.model ?? defaultModel }
}

export type TraitsConfig = typeof TraitsConfig.Encoded
export const TraitsConfig = S.Struct({
  decisionConcurrency: S.Int.check(S.isGreaterThan(0))
    .pipe(S.withDecodingDefault(Effect.succeed(4)))
    .annotate({
      description: "Maximum concurrent decision model requests. Defaults to 4."
    }),
  excludeGitignored: S.Boolean.pipe(S.withDecodingDefault(Effect.succeed(true))).annotate({
    description: "Exclude Git-ignored files from checks by default. Set false to disable the Git file-set filter."
  }),
  excludes: S.Array(S.NonEmptyString)
    .pipe(S.withDecodingDefault(Effect.succeed([])))
    .annotate({
      description:
        "Filenames or native filesystem glob patterns excluded from trait checks, relative to traits.ts or absolute. Use directory/** to exclude a subtree. Bare directories are not expanded; escape glob characters in literal filenames using native glob syntax."
    }),
  layerDecisionModel: S.declare(
    (
      value
    ): value is
      | DecisionModelLayer
      | ((options: { readonly model: string; readonly provider: DecisionProvider }) => DecisionModelLayer) =>
      Layer.isLayer(value) || typeof value === "function"
  )
    .pipe(S.withDecodingDefault(Effect.sync(() => layerDefaultDecisionModel)))
    .annotate({
      description:
        "Decision model layer, or a function from a model id and provider to one. The function form lets the CLI --provider and --model flags choose the decision model; it defaults to jev and jev-latest. Defaults to TypeSafe Jev (TYPESAFE_API_KEY) or Gemini (GEMINI_API_KEY)."
    }),
  layerLanguageModel: S.declare(
    (
      value
    ): value is Layer.Layer<LanguageModel.LanguageModel, any, NodeServices.NodeServices | HttpClient.HttpClient> =>
      Layer.isLayer(value)
  )
    .pipe(S.optional)
    .annotate({
      description:
        "Language model for trait decomposition and reconciliation. When omitted, derive_trait returns GenerationRequired and the calling agent supplies the generated JSON."
    })
})

type DecisionModelLayer = Layer.Layer<
  DecisionModel.DecisionModel,
  any,
  NodeServices.NodeServices | HttpClient.HttpClient
>

export class FixedDecisionModelError extends Data.TaggedError("FixedDecisionModelError")<{
  readonly model?: string | undefined
  readonly provider?: DecisionProvider | undefined
}> {
  override get message() {
    const flag =
      this.model !== undefined
        ? `--model ${this.model}`
        : this.provider !== undefined
          ? `--provider ${this.provider}`
          : "the selection"
    return `traits.ts exports layerDecisionModel as a Layer, so ${flag} cannot apply. Export a function ({ model, provider }) => Layer to choose the model.`
  }
}

export class MissingApiKeyError extends Data.TaggedError("MissingApiKeyError")<{}> {
  override get message() {
    return "TYPESAFE_API_KEY is not set. When traits.ts is absent or exports no layerDecisionModel, Traits uses the TypeSafe decision model and reads its key from the process environment only. Provide it from the Keychain item typesafe-api-key through Varlock (varlock run -- traits ...), or set it in the caller's environment."
  }
}

export const layerDefaultDecisionModel = (options: {
  readonly model: string
  readonly provider?: DecisionProvider | undefined
}) => {
  const selection = resolveDecisionSelection(options)
  if (selection.provider === "gemini") {
    return GeminiDecisionModel.layerConfig({ model: selection.model })
  }
  return Effect.gen(function* () {
    const apiKey = yield* Config.Redacted("TYPESAFE_API_KEY").pipe(Effect.mapError(() => new MissingApiKeyError()))
    return TypeSafeDecisionModel.layer({ model: selection.model }).pipe(Layer.provide(TypeSafeClient.layer({ apiKey })))
  }).pipe(Layer.unwrap)
}

const readEnvProvider = Effect.gen(function* () {
  const raw = yield* Config.option(Config.String("TRAITS_PROVIDER"))
  if (Option.isNone(raw)) return undefined
  const trimmed = raw.value.trim()
  if (trimmed === "") return undefined
  return yield* S.decodeUnknownEffect(DecisionProvider)(trimmed)
})

const importConfig = Effect.fn("TraitsConfig.import")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  if (!(yield* fs.exists(file))) return {}
  const url = yield* path.toFileUrl(file)
  const module = yield* Effect.promise(() => import(url.href))
  return module.default
})

const load = Effect.gen(function* () {
  const path = yield* Path.Path
  const configRoot = yield* getWorktreeRoot
  const source = yield* importConfig(path.join(configRoot, "traits.ts"))
  const config = yield* pipe(source, S.decodeUnknownEffect(TraitsConfig))
  const layerContext = Layer.effect(
    TraitsContext,
    Effect.gen(function* () {
      const excludes = Array.appendAll(
        Array.flatMap([".git", ".worktrees"], (directory) => [`**/${directory}`, `**/${directory}/**`]),
        Array.map(config.excludes, (pattern) =>
          path.isAbsolute(pattern) ? path.relative(configRoot, pattern) : pattern
        )
      )
      const semaphore = yield* Semaphore.make(config.decisionConcurrency)
      return { config, configRoot, excludes, semaphore }
    })
  )
  return { config, layerContext }
})

export const layerContext = load.pipe(
  Effect.map((loaded) => loaded.layerContext),
  Layer.unwrap
)

export const layerWith = (options: {
  readonly provider?: DecisionProvider | undefined
  readonly model?: string | undefined
}) =>
  Effect.gen(function* () {
    const { config, layerContext } = yield* load
    const decisionModel = config.layerDecisionModel
    if (typeof decisionModel !== "function" && (options.model !== undefined || options.provider !== undefined)) {
      return yield* new FixedDecisionModelError({ model: options.model, provider: options.provider })
    }
    const envProvider =
      options.provider === undefined && options.model === undefined ? yield* readEnvProvider : undefined
    const selection = resolveDecisionSelection({
      provider: options.provider ?? envProvider,
      model: options.model
    })
    return Layer.mergeAll(
      // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context
      (typeof decisionModel === "function" ? decisionModel(selection) : decisionModel).pipe(Layer.orDie),
      config.layerLanguageModel === undefined
        ? Layer.empty
        : // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context
          config.layerLanguageModel.pipe(Layer.orDie),
      layerContext
    )
  }).pipe(Layer.unwrap)

export const layer = layerWith({})
