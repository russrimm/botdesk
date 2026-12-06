/**
 * Thin model-client contract that mirrors the Azure OpenAI / Foundry **Responses API** items 1:1 (snake_case wire
 * names), so a scripted test double and the real client are interchangeable and scripts read like real API traffic.
 */

export type JsonObject = Record<string, unknown>;

// --- request ---------------------------------------------------------------
export interface InputTextPart {
  type: 'input_text';
  text: string;
}

export interface InputImagePart {
  type: 'input_image';
  /** `data:image/png;base64,...` or an https URL. */
  image_url: string;
  detail?: 'low' | 'high' | 'auto' | 'original';
}

export type InputContentPart = InputTextPart | InputImagePart;

export interface InputMessage {
  type?: 'message';
  role: 'user' | 'assistant' | 'system' | 'developer';
  content: string | InputContentPart[];
}

export interface FunctionCallOutputItem {
  type: 'function_call_output';
  call_id: string;
  output: string;
}

export interface SafetyCheck {
  id: string;
  code?: string | null;
  message?: string | null;
}

export interface ComputerCallOutputItem {
  type: 'computer_call_output';
  call_id: string;
  /** Checks the human approved; echo exactly what the model reported. */
  acknowledged_safety_checks?: SafetyCheck[];
  output: {
    type: 'computer_screenshot';
    image_url: string;
    detail?: 'low' | 'high' | 'auto' | 'original';
  };
}

export type InputItem = InputMessage | FunctionCallOutputItem | ComputerCallOutputItem;

export interface FunctionToolDef {
  type: 'function';
  name: string;
  description: string;
  /** JSON Schema (object). */
  parameters: JsonObject;
  strict?: boolean;
}

/** The GA computer-use tool: no display size, the executor owns the viewport. */
export interface ComputerToolDef {
  type: 'computer';
}

export type ToolDef = FunctionToolDef | ComputerToolDef;

export type TextFormat =
  | { type: 'text' }
  | { type: 'json_object' }
  | {
      type: 'json_schema';
      name: string;
      schema: JsonObject;
      strict?: boolean;
      description?: string;
    };

export interface ModelRequest {
  /** Deployment name; the client fills its default when omitted. */
  model?: string;
  instructions?: string;
  input: string | InputItem[];
  tools?: ToolDef[];
  /** Chains this request onto a stored response. `instructions` and `tools` are NOT inherited and must be resent. */
  previous_response_id?: string;
  max_output_tokens?: number;
  tool_choice?: 'auto' | 'none' | 'required';
  text?: { format: TextFormat };
  reasoning?: { effort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' };
  truncation?: 'auto' | 'disabled';
  store?: boolean;
}

// --- response --------------------------------------------------------------
export interface OutputTextPart {
  type: 'output_text';
  text: string;
}

export interface RefusalPart {
  type: 'refusal';
  refusal: string;
}

export interface OutputMessageItem {
  type: 'message';
  id?: string;
  role?: 'assistant';
  content: (OutputTextPart | RefusalPart)[];
}

export interface FunctionCallItem {
  type: 'function_call';
  id?: string;
  call_id: string;
  name: string;
  /** Raw JSON string produced by the model. */
  arguments: string;
}

/** Computer action exactly as it appears on the wire. */
export type WireComputerAction =
  | {
      type: 'click';
      x: number;
      y: number;
      button?: 'left' | 'right' | 'wheel' | 'back' | 'forward';
      keys?: string[] | null;
    }
  | { type: 'double_click'; x: number; y: number; keys?: string[] | null }
  | { type: 'drag'; path: { x: number; y: number }[]; keys?: string[] | null }
  | { type: 'keypress'; keys: string[] }
  | { type: 'move'; x: number; y: number; keys?: string[] | null }
  | { type: 'screenshot' }
  | {
      type: 'scroll';
      x: number;
      y: number;
      scroll_x: number;
      scroll_y: number;
      keys?: string[] | null;
    }
  | { type: 'type'; text: string }
  | { type: 'wait'; ms?: number };

export interface ComputerCallItem {
  type: 'computer_call';
  id?: string;
  call_id: string;
  /** GA protocol: ordered batch. Execute all of them, then reply with one screenshot. */
  actions?: WireComputerAction[];
  /** Preview protocol: a single action. */
  action?: WireComputerAction;
  pending_safety_checks?: SafetyCheck[] | null;
  status?: string;
}

export interface ReasoningItem {
  type: 'reasoning';
  id?: string;
  summary?: unknown[];
}

/** Unknown item types are passed through untouched. */
export interface OtherOutputItem {
  type: string;
  [key: string]: unknown;
}

export type OutputItem =
  | OutputMessageItem
  | FunctionCallItem
  | ComputerCallItem
  | ReasoningItem
  | OtherOutputItem;

export interface ModelUsage {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
}

export interface ModelResponse {
  id: string;
  status?: 'completed' | 'incomplete' | 'failed' | 'in_progress' | 'cancelled' | 'queued';
  output: OutputItem[];
  usage?: ModelUsage;
  incomplete_details?: { reason?: string } | null;
  error?: { code?: string; message?: string } | null;
}

export interface ModelCallOptions {
  signal?: AbortSignal;
  /** Which part of the runtime is calling: `planner` | `cua` | `review` | `summarize` | `skill`. Used for routing in tests and logs. */
  label?: string;
}

export interface ModelClient {
  create(request: ModelRequest, options?: ModelCallOptions): Promise<ModelResponse>;
}

// --- helpers ---------------------------------------------------------------
export function isMessageItem(item: OutputItem): item is OutputMessageItem {
  return item.type === 'message' && Array.isArray((item as OutputMessageItem).content);
}

export function isFunctionCall(item: OutputItem): item is FunctionCallItem {
  return item.type === 'function_call' && typeof (item as FunctionCallItem).call_id === 'string';
}

export function isComputerCall(item: OutputItem): item is ComputerCallItem {
  return item.type === 'computer_call' && typeof (item as ComputerCallItem).call_id === 'string';
}

/** Concatenated assistant text of a response (refusals included so they are never silently dropped). */
export function responseText(response: ModelResponse): string {
  const parts: string[] = [];
  for (const item of response.output) {
    if (!isMessageItem(item)) continue;
    for (const c of item.content) {
      if (c.type === 'output_text') parts.push(c.text);
      else if (c.type === 'refusal') parts.push(c.refusal);
    }
  }
  return parts.join('\n').trim();
}

export function functionCalls(response: ModelResponse): FunctionCallItem[] {
  return response.output.filter(isFunctionCall);
}

export function computerCalls(response: ModelResponse): ComputerCallItem[] {
  return response.output.filter(isComputerCall);
}

/** Number of images the request itself carries (the computer tool allows exactly one per request). */
export function countInputImages(request: ModelRequest): number {
  if (typeof request.input === 'string') return 0;
  let n = 0;
  for (const item of request.input) {
    if ('output' in item && item.type === 'computer_call_output') {
      if (item.output.image_url) n += 1;
    } else if ('content' in item && Array.isArray(item.content)) {
      n += item.content.filter((p) => p.type === 'input_image').length;
    }
  }
  return n;
}
