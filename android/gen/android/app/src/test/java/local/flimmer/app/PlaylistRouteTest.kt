package local.flimmer.app

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PlaylistRouteTest {
  @Test fun acceptsPlaylistRoutes() {
    for (path in listOf("/playlist/234", "/playlist/1/", "/v/example-123/stream", "/v/abc%2Fdef/stream/")) {
      assertTrue(path, isPlaylistRoute(path))
    }
  }

  @Test fun rejectsPagesSubstringsAndSegments() {
    assertFalse(isPlaylistRoute(null))
    for (path in listOf("", "/", "/movie/123", "/playlist/", "/playlist/abc", "/playlist/1/2.ts",
        "/v//stream", "/v/a/b/stream", "/v/x/stream/segment", "/image?u=/playlist/123", "/api/playlist/1")) {
      assertFalse(path, isPlaylistRoute(path))
    }
  }
}
