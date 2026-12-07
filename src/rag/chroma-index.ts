import "dotenv/config";
import { ChromaClient } from "chromadb";
import { splitIntoChunks } from "./retrieval.js";
import { splitIntoRecursiveChunks } from "./recursive-chunking.js";
import { createEmbeddings } from "./embedding-retrieval.js";
import { documents } from "./dataset.js";

const chroma = new ChromaClient({
  host: process.env.CHROMA_HOST || "localhost",
  port: Number(process.env.CHROMA_PORT || 8000),
  ssl: false,
});

async function indexCollection(
  collectionName: string,
  chunks: { id: string; source: string; content: string }[],
): Promise<void> {
  if (collectionName === process.env.CHROMA_COLLECTION) {
    throw new Error(
      `Refusing to overwrite production collection: ${collectionName}`,
    );
  }

  const embeddings = await createEmbeddings(
    chunks.map((chunk) => chunk.content),
  );

  try {
    await chroma.deleteCollection({ name: collectionName });
    console.log(`Deleted existing collection: ${collectionName}`);
  } catch {
    console.log(`No existing collection to delete: ${collectionName}`);
  }

  const collection = await chroma.createCollection({
    name: collectionName,
    configuration: {
      hnsw: {
        space: "cosine",
      },
    },
    embeddingFunction: null,
  });

  await collection.upsert({
    ids: chunks.map((chunk) => chunk.id),
    embeddings,
    documents: chunks.map((chunk) => chunk.content),
    metadatas: chunks.map((chunk) => ({
      source: chunk.source,
    })),
  });

  console.log(
    `Stored ${await collection.count()} chunks in ${collectionName}`,
  );
}

async function main(): Promise<void> {
  const basicChunks = splitIntoChunks(documents, 180, 30);
  const recursiveChunks = splitIntoRecursiveChunks(
    documents,
    180,
    30,
  );

  console.log(`Basic chunks: ${basicChunks.length}`);
  console.log(`Recursive chunks: ${recursiveChunks.length}`);

  await indexCollection("fastify_issues_basic_eval", basicChunks);
  await indexCollection(
    "fastify_issues_recursive_eval",
    recursiveChunks,
  );
}

main().catch((error: unknown) => {
  console.error("Chroma indexing failed:", error);
  process.exitCode = 1;
});
