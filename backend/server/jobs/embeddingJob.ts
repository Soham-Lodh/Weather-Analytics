import { supabaseRest, isSupabaseConfigured } from '../db/supabase';
import { generateEmbedding, isEmbeddingAvailable, getEmbeddingProvider } from '../lib/embedding';
import { startJobRun, finishJobRun, type JobResult } from './jobRunner';

const MAX_RETRIES = 2;
const PAGE_SIZE = 300;

type EmbeddingMetadata = { embedding_provider: string; embedding_model: string; embedding_dimensions: number };
type RelatedEmbedding = EmbeddingMetadata | EmbeddingMetadata[] | null;

function matchesProvider(row: RelatedEmbedding, provider: ReturnType<typeof getEmbeddingProvider>) {
  const metadata = Array.isArray(row) ? row[0] : row;
  return metadata?.embedding_provider === provider.providerName &&
    metadata.embedding_model === provider.modelName && Number(metadata.embedding_dimensions) === provider.dimensions;
}

async function generateWithRetry(text: string): Promise<number[] | null> {
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const embedding = await generateEmbedding(text);
    if (embedding) return embedding;
    if (attempt < MAX_RETRIES) await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
  }
  return null;
}

/**
 * The embedding job processes ALL embedding surfaces, not just canonical events:
 *   1. event_embeddings   (canonical events)
 *   2. source_embeddings  (source observations)
 *   3. search_documents   (search corpus, incl. external research)
 * Re-embeds only when content provider/model/dimensions changed (idempotent),
 * records metadata, and reports partial progress on failures.
 */
let inFlight: Promise<JobResult> | undefined;
export function runEmbeddingJob(): Promise<JobResult> {
  return inFlight ??= embedMissing().finally(() => { inFlight = undefined; });
}

async function embedMissing(): Promise<JobResult> {
  const runId = await startJobRun('embedding');
  const result: JobResult = {
    jobType: 'embedding',
    status: 'COMPLETED',
    recordsProcessed: 0,
    recordsCreated: 0,
    recordsUpdated: 0,
    recordsRejected: 0,
  };

  if (!isSupabaseConfigured()) {
    result.status = 'FAILED';
    result.errorMessage = 'Supabase is not configured';
    if (runId) await finishJobRun(runId, result);
    return result;
  }
  if (!isEmbeddingAvailable()) {
    result.status = 'FAILED';
    result.errorMessage = 'GEMINI_API_KEY is not configured; embeddings are unavailable';
    if (runId) await finishJobRun(runId, result);
    return result;
  }

  const provider = getEmbeddingProvider();

  const metadata = {
    embedding_provider: provider.providerName,
    embedding_model: provider.modelName,
    embedding_dimensions: provider.dimensions,
  };
  const fields = Object.keys(metadata).join(',');
  // Limit provider calls to one at a time. Avoid returning a 1536-element
  // vector from the database after every successful write.
  async function store(text: string, path: string, reference?: Record<string, string>) {
    const embedding = await generateWithRetry(text.trim());
    if (!embedding) {
      result.recordsRejected++;
      return;
    }
    try {
      await supabaseRest(path, {
        method: reference ? 'POST' : 'PATCH',
        headers: { Prefer: reference ? 'resolution=merge-duplicates,return=minimal' : 'return=minimal' },
        body: JSON.stringify({
          ...reference, ...metadata, embedding: JSON.stringify(embedding),
          ...(reference && { content_text: text.trim().slice(0, 5000) }),
        }),
      });
      if (reference) result.recordsCreated++;
      else result.recordsUpdated++;
    } catch {
      result.recordsRejected++;
    }
  }

  try {
    // Embed only metadata for the selected parents. Fetching the complete
    // embedding tables separately was silently truncated at the REST row cap.
    const events = await supabaseRest<Array<{ id: string; title: string; description: string | null; event_type: string; event_embeddings: RelatedEmbedding }>>(
      `canonical_events?select=id,title,description,event_type,event_embeddings(${fields})&event_embeddings.embedding=not.is.null&order=updated_at.desc,id.asc&limit=${PAGE_SIZE}`,
    );
    for (const event of events) {
      result.recordsProcessed++;
      if (!matchesProvider(event.event_embeddings, provider)) {
        await store(`${event.title}. ${event.description || ''}. Type: ${event.event_type}`,
          'event_embeddings?on_conflict=event_id', { event_id: event.id });
      }
    }

    const observations = await supabaseRest<Array<{ id: string; title: string; raw_content: string | null; source_embeddings: RelatedEmbedding }>>(
      `source_observations?select=id,title,raw_content,source_embeddings(${fields})&source_embeddings.embedding=not.is.null&order=retrieved_at.desc,id.asc&limit=${PAGE_SIZE}`,
    );
    for (const item of observations) {
      result.recordsProcessed++;
      if (!matchesProvider(item.source_embeddings, provider)) {
        await store(`${item.title}. ${item.raw_content || ''}`,
          'source_embeddings?on_conflict=observation_id', { observation_id: item.id });
      }
    }

    // Filter before LIMIT so completed documents cannot crowd out older work.
    const stale = Object.entries(metadata).flatMap(([field, value]) =>
      [`${field}.is.null`, `${field}.neq.${encodeURIComponent(String(value))}`]);
    const documents = await supabaseRest<Array<{ id: string; title: string; content: string }>>(
      `search_documents?select=id,title,content&or=(embedding.is.null,${stale.join(',')})&order=updated_at.desc,id.asc&limit=${PAGE_SIZE}`,
    );
    for (const doc of documents) {
      result.recordsProcessed++;
      await store(`${doc.title}. ${doc.content}`, `search_documents?id=eq.${doc.id}`);
    }

    if (result.recordsRejected > 0 && result.recordsCreated + result.recordsUpdated === 0) {
      result.status = 'FAILED';
      result.errorMessage = 'All embedding writes failed';
    } else if (result.recordsRejected > 0) {
      result.status = 'PARTIAL';
    }
  } catch (err) {
    result.status = 'FAILED';
    result.errorMessage = (err as Error).message;
  }

  if (runId) await finishJobRun(runId, result);
  return result;
}
