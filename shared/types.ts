import { z } from "zod";
export const categories = [
  "Timing & Rhythm",
  "Dynamics & Balance",
  "Pitch & Accuracy",
  "Articulation & Pedal",
  "Technique & Fingering",
  "Phrasing",
] as const;
export type Coverage =
  | "full_musicxml"
  | "visual_pages_verified"
  | "unavailable_for_passage";
export const passageSchema = z
  .object({
    passageLabel: z
      .string()
      .trim()
      .max(200)
      .transform((value) => value || "Full piece")
      .default("Full piece"),
    measureStart: z.number().finite().int().positive().nullable().default(null),
    measureEnd: z.number().finite().int().positive().nullable().default(null),
    scorePages: z
      .string()
      .trim()
      .max(1000)
      .transform((value) => value || null)
      .nullable()
      .default(null),
  })
  .refine(
    ({ measureStart, measureEnd }) =>
      (measureStart === null) === (measureEnd === null),
    {
      message: "Measure start and end must be provided together",
      path: ["measureEnd"],
    },
  )
  .refine(
    ({ measureStart, measureEnd }) =>
      measureStart === null || measureEnd === null || measureEnd >= measureStart,
    {
      message: "Measure end must be greater than or equal to measure start",
      path: ["measureEnd"],
    },
  );
export type Passage = z.infer<typeof passageSchema>;
export const telemetrySchema = z.object({
  duration: z.number().finite().nonnegative(),
  localTempoDeviation: z.number().finite().nullable().optional(),
  ioiCv: z.number().finite().nullable(),
  hesitationPauseCount: z.number().int().nonnegative().nullable(),
  beatCount: z.number().int().nonnegative(),
  noteCount: z.number().int().nonnegative(),
  rmsDynamicRangeDb: z.number().finite().nullable(),
  velocityRange: z.number().finite().nullable(),
  splitRegisterMeanDiff: z.number().finite().nullable(),
  pitchMatchRate: z.number().min(0).max(1).nullable(),
  lowRegisterCount: z.number().int().nonnegative().default(0),
  highRegisterCount: z.number().int().nonnegative().default(0),
});
export type Telemetry = z.infer<typeof telemetrySchema>;
export const analysisSchema = z.object({
  telemetry: telemetrySchema,
  comparability: z.enum(["baseline", "full", "inconclusive"]),
  alignment: z.object({
    similarity: z.number().finite().nullable(),
    durationRatio: z.number().finite().nullable(),
    reason: z.string(),
  }),
});
export type Analysis = z.infer<typeof analysisSchema>;
export const mutationSchema = z.object({
  action: z.enum(["add", "update", "resolve"]),
  pointId: z.string().uuid().nullable().optional(),
  version: z.number().int().positive().nullable().optional(),
  category: z.enum(categories),
  facet: z.enum(["timing", "dynamics", "hand_balance", "pitch"]),
  text: z.string().min(1).max(4000),
});
export type Mutation = z.infer<typeof mutationSchema>;
export const teacherResponseSchema = z.object({
  summary: z.string(),
  observations: z.array(
    z.object({
      text: z.string(),
      basis: z.enum(["telemetry", "score", "practice"]),
      metric: z.string().nullable(),
    }),
  ),
  references: z.array(z.object({ id: z.string(), claim: z.string() })),
  mutations: z.array(mutationSchema),
});
export type TeacherResponse = z.infer<typeof teacherResponseSchema>;

const positiveInt = z.number().int().positive();
const identifier = z.string().min(1).max(128);
const timestamp = z.iso.datetime({ offset: true });

export const practiceStreakSchema = z.object({
  currentStreak: z.number().int().nonnegative(),
  longestStreak: z.number().int().nonnegative(),
  daysLeftBeforeBreak: z.number().int().nonnegative(),
  practicedToday: z.boolean(),
  status: z.enum(["active", "at_risk", "broken", "none"]),
  lastPracticeDate: z.iso.date().nullable(),
  breakAfterDate: z.iso.date().nullable(),
  graceWindowDays: z.number().int().nonnegative(),
  recentPracticeDates: z.array(z.iso.date()),
  localToday: z.iso.date(),
  timezone: z.string().min(1),
});
export type PracticeStreak = z.infer<typeof practiceStreakSchema>;

function validMeasures(measureStart: number | null, measureEnd: number | null) {
  return passageSchema.safeParse({ measureStart, measureEnd }).success;
}

export const learnedRangeSchema = z.object({
  id: identifier,
  label: z.string().trim().max(200),
  measureStart: positiveInt.nullable(),
  measureEnd: positiveInt.nullable(),
  pageStart: positiveInt.nullable(),
  pageEnd: positiveInt.nullable(),
  learnedAt: timestamp,
}).refine(
  (range) => validMeasures(range.measureStart, range.measureEnd),
  { message: "Provide both measures in ascending order", path: ["measureEnd"] },
).refine(
  ({ pageStart, pageEnd }) => (pageStart === null && pageEnd === null) ||
    (pageStart !== null && pageEnd !== null && pageEnd >= pageStart),
  { message: "Provide both pages in ascending order", path: ["pageEnd"] },
);
export type LearnedRange = z.infer<typeof learnedRangeSchema>;

const progressFields = z.object({
  currentSection: z.string().trim().max(200),
  currentMeasureStart: positiveInt.nullable(),
  currentMeasureEnd: positiveInt.nullable(),
  currentPage: positiveInt.nullable(),
  version: z.number().int().nonnegative(),
}).refine(
  (progress) => validMeasures(progress.currentMeasureStart, progress.currentMeasureEnd),
  { message: "Provide both measures in ascending order", path: ["currentMeasureEnd"] },
);
export const pieceProgressInputSchema = progressFields.safeExtend({
  learnedSections: z.array(learnedRangeSchema),
  statusNote: z.string().trim().max(1000),
});
export type PieceProgressInput = z.infer<typeof pieceProgressInputSchema>;
export const pieceProgressSchema = pieceProgressInputSchema.safeExtend({
  pieceId: identifier,
  updatedAt: timestamp.nullable(),
});
export type PieceProgress = z.infer<typeof pieceProgressSchema>;
export const pieceProgressSummarySchema = progressFields.safeExtend({
  pieceId: identifier,
  learnedCount: z.number().int().nonnegative(),
  updatedAt: timestamp.nullable(),
});
export type PieceProgressSummary = z.infer<typeof pieceProgressSummarySchema>;

export const spotTipsSchema = z.object({
  spotSummary: z.string(),
  coverage: z.enum(["full_musicxml", "visual_pages_verified", "unavailable_for_passage"]),
  source: z.enum(["score_analysis", "teacher_ai", "unavailable"]),
  fingering: z.string(),
  timing: z.string(),
  pedal: z.string(),
  handCoordination: z.string(),
  generatedAt: timestamp,
});
export type SpotTips = z.infer<typeof spotTipsSchema>;

export const proactiveCoachingContentSchema = z.object({
  relevanceReason: z.string().min(1),
  explanation: z.string().min(1),
  exercise: z.object({
    title: z.string().min(1),
    durationMinutes: positiveInt,
    steps: z.array(z.string().min(1)).min(1),
  }),
});
export const proactiveSuggestionSchema = proactiveCoachingContentSchema.extend({
  sessionId: identifier,
  point: mutationSchema.pick({ category: true, facet: true, text: true }).extend({
    id: identifier,
    version: positiveInt,
  }),
  source: z.enum(["teacher_ai", "fallback"]),
});
export type ProactiveSuggestion = z.infer<typeof proactiveSuggestionSchema>;
export const practiceSessionSchema = z.object({
  id: identifier,
  pieceId: identifier,
  selectedPointId: identifier.nullable(),
  selectedPointVersion: positiveInt.nullable(),
  suggestion: proactiveSuggestionSchema.nullable(),
  disposition: z.enum(["pending", "dismissed", "snoozed", "completed", "empty"]).nullable(),
  createdAt: timestamp,
  respondedAt: timestamp.nullable(),
});
export type PracticeSession = z.infer<typeof practiceSessionSchema>;
