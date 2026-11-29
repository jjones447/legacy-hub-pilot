import { citations } from '../../_lib/site-helper-knowledge.mjs';

export async function converse({ body, loadSources }) {
  const message = body?.message;
  if (typeof message !== 'string' || !message.trim() || message.length > 4000) {
    return { status: 400, error: 'Please send a message of 1–4,000 characters.' };
  }
  const history = body.history ?? [];
  if (!Array.isArray(history) || history.length > 10 || history.some(turn =>
    !turn || !['user', 'assistant'].includes(turn.role) || typeof turn.content !== 'string' || turn.content.length > 4000
  ) || history.reduce((sum, turn) => sum + turn.content.length, 0) > 16000) {
    return { status: 400, error: 'Conversation history is too long or invalid. Reload to start a new conversation.' };
  }
  const question = message.trim();
  if (/^(?:hi|hello|hey|good (?:morning|afternoon|evening)|you there)[!.? ]*$/i.test(question)) {
    return { status: 200, reply: 'Hello! I can answer questions from the Legacy website and Staff guides. What would you like to know?' };
  }

  const sources = await loadSources(question);
  if (!sources.length) {
    return { status: 200, reply: 'I couldn’t find an answer in the Legacy website or Staff guides. Try naming the page or Staff task. To preview a change, use Guided modification.' };
  }
  const reply = sources.map(source => source.text).join('\n\n');
  return { status: 200, reply, sources: citations(sources) };
}
