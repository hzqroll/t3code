import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { syncKnowledgeVaults } from "./KnowledgeVault.ts";
import * as PullRequestProviderRegistry from "../pullRequest/PullRequestProviderRegistry.ts";
import * as Deployment from "./Deployment.ts";
import * as CaptureAssist from "./KnowledgeCaptureAssist.ts";
import * as FinalAcceptance from "./FinalAcceptance.ts";
import * as Governance from "./Governance.ts";
import * as Delivery from "./Delivery.ts";
import * as DeliveryForge from "./DeliveryForge.ts";
import * as Evidence from "./Evidence.ts";
import * as StageWorkbench from "./StageWorkbench.ts";
import * as Layer from "effect/Layer";
import * as Database from "./Database.ts";
import * as Review from "./Review.ts";
import * as RoleProfiles from "./RoleProfiles.ts";
import * as StageAccess from "./StageAccess.ts";
import * as StageDispatch from "./StageDispatch.ts";
import * as Development from "./Development.ts";
import * as DevelopmentAccess from "./DevelopmentAccess.ts";
import * as DevelopmentGit from "./DevelopmentGit.ts";
import * as CandidateValidation from "./CandidateValidation.ts";
import * as CandidateBrowserCheck from "./CandidateBrowserCheck.ts";
import * as StaticCandidateSite from "./StaticCandidateSite.ts";

const reviewAndStages = Layer.merge(Review.layer, StageDispatch.layer).pipe(
  Layer.provideMerge(Database.layer),
);
export const evidence = Evidence.layer.pipe(
  Layer.provideMerge(Layer.merge(reviewAndStages, RoleProfiles.layer)),
);
export const developmentAccess = DevelopmentAccess.layer.pipe(
  Layer.provideMerge(DevelopmentGit.layer),
  Layer.provideMerge(Database.layer),
);
export const execution = Layer.mergeAll(
  StageAccess.layer,
  StageWorkbench.layer,
  Development.layer,
).pipe(Layer.provideMerge(Layer.merge(evidence, developmentAccess)));

export const knowledgePolling = Layer.effectDiscard(
  Effect.gen(function* () {
    const db = yield* Database.Database;
    yield* syncKnowledgeVaults(db).pipe(
      Effect.catch(() =>
        Effect.logWarning("Could not synchronize codeAgent engineering knowledge"),
      ),
      Effect.repeat(Schedule.spaced(Development.KNOWLEDGE_VAULT_SYNC_INTERVAL)),
      Effect.forkScoped,
    );
  }),
).pipe(Layer.provide(Database.layer));

export const validation = CandidateValidation.layer.pipe(
  Layer.provide(CandidateBrowserCheck.layer.pipe(Layer.provide(StaticCandidateSite.layer))),
  Layer.provide(Layer.merge(Review.layer, DevelopmentGit.layer)),
  Layer.provide(Database.layer),
);

const deployment = Deployment.layer.pipe(
  Layer.provide(Review.layer),
  Layer.provide(Database.layer),
);
const finalAcceptance = FinalAcceptance.layer.pipe(
  Layer.provide(Layer.mergeAll(validation, Review.layer, deployment)),
  Layer.provide(Database.layer),
);
export const captureAssist = CaptureAssist.layer.pipe(
  Layer.provide(Review.layer),
  Layer.provide(Database.layer),
);
export const acceptance = Layer.mergeAll(
  deployment,
  finalAcceptance,
  Governance.layer.pipe(Layer.provide(Layer.merge(validation, Review.layer))),
  Delivery.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        finalAcceptance,
        Review.layer,
        DeliveryForge.layer.pipe(
          Layer.provide(DevelopmentGit.layer),
          Layer.provide(PullRequestProviderRegistry.layer),
        ),
      ),
    ),
  ),
).pipe(Layer.provide(Database.layer));
