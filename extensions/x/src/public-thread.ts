import type { XApiClient, XPost, XUser } from "./api.js";

export function hasPublicXPostMetadata(post: XPost, authors: ReadonlyMap<string, XUser>): boolean {
  return !post.withheld && authors.get(post.author_id)?.protected === false;
}

export function publicXRequestTitle(text: string): string | undefined {
  const words = text.trim().split(/\s+/u);
  const first = words.findIndex((word) => !/^@[A-Za-z0-9_]{1,15}[,:]?$/u.test(word));
  if (first < 0) {
    return undefined;
  }
  const title = Array.from(words.slice(first).join(" "));
  return title.length > 100
    ? `${title.slice(0, 99).join("").trimEnd()}…`
    : title.join("") || undefined;
}

export async function verifyPublicXThread(
  api: Pick<XApiClient, "getPublicPosts">,
  posts: readonly XPost[],
  signal: AbortSignal,
  rootId: string,
  onVerified?: (authors: ReadonlyMap<string, XUser>) => void,
): Promise<boolean> {
  if (!posts.some((post) => post.id === rootId)) {
    return false;
  }
  try {
    const page = await api.getPublicPosts(
      posts.map((post) => post.id),
      signal,
    );
    signal.throwIfAborted();
    const publicPosts = new Map(page.data.map((post) => [post.id, post]));
    const authors = new Map(page.includes.users.map((user) => [user.id, user]));
    const verified = posts.every((post) => {
      const publicPost = publicPosts.get(post.id);
      return (
        publicPost !== undefined &&
        publicPost.text === post.text &&
        publicPost.author_id === post.author_id &&
        publicPost.conversation_id === post.conversation_id &&
        !post.withheld &&
        hasPublicXPostMetadata(publicPost, authors)
      );
    });
    if (verified) {
      onVerified?.(authors);
    }
    return verified;
  } catch {
    signal.throwIfAborted();
    return false;
  }
}
