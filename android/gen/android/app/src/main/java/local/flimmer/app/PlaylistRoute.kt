package local.flimmer.app

// Android's WebView reports requests, not the response MIME type. Match only
// the encoded path. Flimmer still verifies the HLS body and video segments.
private val PLAYLIST_ROUTE = Regex("/(?:playlist/[0-9]+|v/[^/]+/stream)/?")

internal fun isPlaylistRoute(encodedPath: String?): Boolean =
  encodedPath != null && PLAYLIST_ROUTE.matches(encodedPath)
