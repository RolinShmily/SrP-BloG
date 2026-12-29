import { getAllPosts, getAllTags } from "../content.server";
import { buildSitemapEntries, buildSitemapXml } from "@/lib/sitemap";

/** Resource route: emits `build/client/sitemap.xml` during prerender. */
export async function loader() {
  const [posts, tags] = await Promise.all([
    getAllPosts("zh", { includeDrafts: false }),
    getAllTags("zh", { includeDrafts: false }),
  ]);

  return new Response(buildSitemapXml(buildSitemapEntries(posts, tags)), {
    headers: {
      "content-type": "application/xml; charset=utf-8",
      "cache-control": "public, max-age=0, must-revalidate",
    },
  });
}
