# Patching the client

The client has the publisher's addresses built in, so it has to be pointed at
the server. `tools/patch_client.py` does that to a copy of the 1.5.7 apk you
already have and writes a new apk; the one you supply is never modified. It
needs Python 3.9+ and a JDK to sign the result (`keytool` and `jarsigner`, found
on `PATH` or under `JAVA_HOME`).

> [!WARNING]
> Uninstalling deletes the save. The client keeps one at
> `/sdcard/Android/data/com.tinyco.futurama/last_save`, and Android removes that
> directory along with the package. Back it up first, or it is gone.

1. Back up the save, if the original is installed and its progress is worth
   keeping:

   ```sh
   adb pull /sdcard/Android/data/com.tinyco.futurama/last_save last_save
   ```

   Keep that file somewhere off the device. "Restoring a save" below puts it
   back after the patched client is running.

2. Copy the apk off your device, with USB debugging on:

   ```sh
   adb shell pm path com.tinyco.futurama   # prints package:/data/app/.../base.apk
   adb pull /data/app/.../base.apk fwot-1.5.7.apk
   ```

3. Patch it with the server's address -- the same one it uses as `publicUrl`:

   ```sh
   python tools/patch_client.py fwot-1.5.7.apk --server http://192.0.2.10:8090
   ```

4. If the original is still installed, uninstall it first: the patched apk is
   signed with a different key, so Android will not install it over the
   original. Every patcher run makes a new key, so a later re-patch needs an
   uninstall too -- and another backup.

   ```sh
   adb uninstall com.tinyco.futurama
   ```

5. Install the result. You may need to grant it storage permissions before the
   first launch.

   ```sh
   adb install fwot-patched.apk
   # Optionally:
   adb shell pm grant com.tinyco.futurama android.permission.READ_EXTERNAL_STORAGE
   adb shell pm grant com.tinyco.futurama android.permission.WRITE_EXTERNAL_STORAGE
   ```

The addresses go into fixed-size slots in the client, so `--server` must be
short: an `https://` host of up to 20 characters, or an `http://` host and port
of up to 21. The patcher refuses one that does not fit.

## Restoring a save

On the machine running the server:

1. Launch the patched client once, so the server creates the player. It comes
   up as a new player; the restore replaces that.
2. Stop the server. It rewrites `data/users.json` from memory, so an edit made
   while it runs is lost.
3. Copy the backup to `data/saves/<your player id>/restored.b64`. The server
   stores saves in the same form the client writes `last_save`, so it goes in
   as it came off the device.
4. Find that player id in `data/users.json` and set its `saveId` to `restored`.
5. Start the server and relaunch the client. It loads the restored save.
