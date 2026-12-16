/** What an agent backend attaches to an assistant message in the `/api/chat` stream. */
export interface AgentMessageMetadata {
  /**
   * When the reply began, in ISO 8601. The panel sets it on the user's messages too, as they
   * are sent. A stored conversation has no other record of when either was written.
   */
  readonly createdAt?: string;
  /**
   * The turn's last allowed step still called tools, so the turn was cut off there. Without
   * a mark the panel shows finished steps and nothing after them, which reads as an agent
   * that hung.
   */
  readonly stepLimitReached?: true;
}
