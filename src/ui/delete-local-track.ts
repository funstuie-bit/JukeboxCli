import { deleteTracks } from "../library/delete";
import type { Track } from "../library/types";
import type { Store } from "./store";

/** Windows won't unlink a file while the player still holds it open. */
export async function deleteLocalTrack({ playback, library, config }: Store, track: Track) {
  if (playback.getState().track?.id === track.id) await playback.stop();
  await deleteTracks(library, [track], config.libraryDir);
}
