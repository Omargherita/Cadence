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
