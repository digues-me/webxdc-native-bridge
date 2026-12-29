export type AskState = "open" | "answered" | "cancelled" | "expired";
export type AskKind = "question" | "approval";
export type AskSelection = "single" | "multiple";
export type AskOptionStyle = "default" | "primary" | "destructive";

export type AskOption = {
  id: string;
  label: string;
  description?: string;
  style: AskOptionStyle;
};

export type AskAnswer = {
  options: string[];
  text?: string;
};

export type AskBatchQuestion = {
  id: string;
  title?: string;
  prompt: string;
  details?: string;
  selection: AskSelection;
  options: AskOption[];
  allowFreeText: boolean;
};

export type AskBatchAnswer = {
  id: string;
  options: string[];
  text?: string;
};

export type AskSnapshot = {
  v: 1;
  seq: number;
  state: AskState;
  kind: AskKind;
  title?: string;
  prompt?: string;
  details?: string;
  selection?: AskSelection;
  options?: AskOption[];
  allowFreeText?: boolean;
  answer?: AskAnswer;
  questions?: AskBatchQuestion[];
  answers?: AskBatchAnswer[];
};

export type AskActionAnswer = {
  action: "answer";
  seq?: number;
  options?: string[];
  text?: string;
  answers?: AskBatchAnswer[];
};

export type AskActionDismiss = {
  action: "dismiss";
};

export type AskAction = AskActionAnswer | AskActionDismiss;

export declare const MAX_BATCH_QUESTIONS: number;
export declare const MIN_BATCH_QUESTIONS: number;
export declare const MAX_DETAILS_CODE_POINTS: number;
export declare const MAX_SINGLE_TEXT_CODE_POINTS: number;
export declare const MAX_BATCH_TEXT_CODE_POINTS: number;

export function sanitizeText(
  value: unknown,
  opts: { maxCodePoints: number; multiline?: boolean },
): string | null;

export function validateSnapshot(payload: unknown): AskSnapshot | null;

export function validateAction(
  payload: unknown,
  snapshot: AskSnapshot | null,
): AskAction | null;

export function reduceAskUpdates(updates: unknown): {
  snapshot: AskSnapshot | null;
  pendingAction: AskAction | null;
};
