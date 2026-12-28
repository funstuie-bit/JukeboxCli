import { fetchResilient } from "../../util/net";
import { spHeaders } from "./full";
import { getWebPlayerToken } from "./token";

export interface SpotifyProfilePlaylist {
  uri: string;
  name: string;
  owner_uri?: string;
}

export interface SpotifyUserProfile {
  playlists: SpotifyProfilePlaylist[];
}

/**
 * List public playlists on a user's profile (tokenless via web-player token).
 * Only playlists owned by that user are returned.
 */
export async function readPublicUserProfile(
  userId: string,
  playlistLimit = 200,
): Promise<SpotifyUserProfile> {
  const { accessToken, clientId } = await getWebPlayerToken();
  const url =
    `https://spclient.wg.spotify.com/user-profile-view/v3/profile/` +
    `${encodeURIComponent(userId)}` +
    `?playlist_limit=${playlistLimit}&artist_limit=0&episode_limit=0&market=from_token`;

  const res = await fetchResilient(url, {
    headers: spHeaders(accessToken, clientId),
  });
  if (!res.ok) {
    throw new Error(
      res.status === 404
        ? `Couldn't find a public Spotify profile for @${userId}.`
        : `Spotify returned ${res.status} for @${userId}.`,
    );
  }

  const data = (await res.json()) as {
    public_playlists?: SpotifyProfilePlaylist[];
  };
  const ownerUri = `spotify:user:${userId}`;
  const playlists = (data.public_playlists ?? []).filter(
    (p) => p.owner_uri === ownerUri,
  );
  return { playlists };
}
