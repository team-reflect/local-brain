-- EmbeddingGemma's truncated 256-dim vectors replace all-MiniLM-L6-v2's
-- 384-dim vectors. vec0 has a fixed width and no ALTER TABLE, and old vectors
-- are incompatible with the new model, so clear `chunk_embeddings` and
-- recreate `chunk_vectors` at 256 dims. Durable tables (`content_chunks`,
-- etc.) stay untouched and incremental backfill re-embeds them automatically.
--
-- `DROP TABLE IF EXISTS` keeps Node's migration test harness (which strips
-- `CREATE VIRTUAL TABLE ... USING vec0` statements) working cleanly.

DELETE FROM chunk_embeddings;
DROP TABLE IF EXISTS chunk_vectors;
CREATE VIRTUAL TABLE chunk_vectors USING vec0(embedding float[256] distance_metric=cosine);
