export type AuditEntry = {
  id: number
  response_id: string
  timestamp_utc: string
  source_type: string
  user_id: string
  user_display_name: string
  ai_system: string
  model_version: string
  input_text: string
  input_source: string
  policy_invoked: string
  reasoning_summary: string
  output_text: string
  downstream_action: string
  parent_response_id: string | null
  session_id?: string
  session_type?: string
  duration_ms?: number
  exit_code?: number
  hostname?: string
  conversation_id?: string | null
  cost_per_response: number | null
  prompt_tokens?: number
  completion_tokens?: number
  prev_hash: string
  entry_hash: string
}