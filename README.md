# Skyvault for TrueNAS

Backs up your [Shade](https://shade.inc) drives to your own TrueNAS. It copies your footage every night, checks the copy, keeps older versions, and tells you when something's wrong.

**It only ever reads from Shade.** Nothing in Skyvault can change or delete your files there.

![Backup running](docs/screenshots/overview-running.png)

## Why It Exists

Shade is where the work happens. Skyvault gives you a second copy that you hold yourself, in plain files and folders you can open without Skyvault.

## What You Need

- TrueNAS 24.10 or newer
- 2 datasets
- 1 Shade API key, and the ID of each Shade drive
- About 15 minutes

## Set It Up

### Step 1: Make Two Datasets

1. Open **Datasets**, then choose **Add Dataset**.
2. Name it `shade-backup`. Pick the **Apps** preset. Set the record size to **1M**.
3. Turn on encryption with a **key**, not a passphrase, so it unlocks after a restart.
4. Do it again for `skyvault-data`. Leave the record size alone.
5. Don't share `skyvault-data` on the network. It holds your keys.

### Step 2: Build It

Open **System > Shell** and paste:

```sh
mkdir -p /tmp/skyvault && cd /tmp/skyvault
curl -fL https://github.com/harrisonwardtechnology/skyvault-for-truenas/archive/refs/heads/main.tar.gz | tar xz --strip-components=1
sudo docker build -t skyvault:2026.12.24 .
```

### Step 3: Start It

1. Open **Apps > Discover Apps**, choose the three dots, then **Install via YAML**.
2. Name it `skyvault`.
3. Paste [truenas-app.yaml](truenas-app.yaml). Change `tank` to your pool name.
4. Save.

### Step 4: Run the Wizard

1. Open the app's **Logs** and copy the setup code.
2. Go to `https://YOUR-TRUENAS:8443`. The browser warns you once, because the certificate is made on your own TrueNAS.
3. Add your authenticator app and save the recovery codes.
4. Follow the rest of the 8 steps. Step 5 copies one small folder twice, which proves Shade, the key and the storage all work.

| Connect Shade | Pick a Schedule |
| --- | --- |
| ![Connect Shade](docs/screenshots/setup-3-shade.png) | ![Schedule](docs/screenshots/setup-6-schedule.png) |

Use a separate Shade account for the key, with the least access that works.

### Step 5: Turn On Snapshots

Skyvault keeps older versions, but it can't protect itself from somebody with TrueNAS access. Snapshots can. Skyvault watches them and tells you if they stop.

1. Open **Data Protection > Periodic Snapshot Tasks**.
2. Add one for `shade-backup`: daily, keep 30 days.
3. Keep the usual name, `auto-%Y-%m-%d_%H-%M`, so Skyvault can read the date.
4. Add one for `skyvault-data`: daily, keep 30 days.

## What It Does

| Part | How It Works |
| --- | --- |
| Copy | rclone `copy`, nightly. Finished files are skipped. A restart picks up where it left off |
| Older Versions | A changed file's older copy moves to `versions/<drive>/<date>` |
| Deleted in Shade | Your copy stays |
| Auto Speed | During work hours it tests the speed every 30 minutes, using the copy itself, then uses 80 percent. Nights and weekends run at full speed. You can set your own number instead |
| Live Tuning | Change the speed while a copy runs. A new number of files at once restarts the copy, and finished files are skipped |
| Check | Weekly. Compares every name and size with Shade |
| Deep Check | Weekly. Reads 500 GB in full, oldest checks first, so it covers about 26 TB a year. You can change the amount |
| Restore Drill | Monthly. Restores up to 5 random files per drive, 20 GB at most, compares every byte with Shade, emails the proof, then removes the scratch copies |
| Restore | Search or browse, then download a file or an older version |
| Rename Guard | A big folder renamed in Shade is put on hold. You choose: move your copy to match, or download again. Everything else keeps backing up |
| Cold Footage | Shows what nobody has changed in 6, 12 or 24 months, by folder. It only reads |
| Weekly Report | Email with copies, checks, storage, snapshots and the key's end date |
| Snapshot Watcher | Alerts when the newest is over a day and a half old, or when more than half vanish |
| Shade Key | Alerts 30, 7 and 1 days before it ends |
| Storage | Warns at 80 percent, critical at 90, stops copying at 95 |
| Wrong Disk Guard | Stops if the dataset isn't mounted |
| Retry | After 5, 15 and 60 minutes, then an alert |
| Alerts | Email (SMTP2GO), text (Twilio, critical only, 20 a day), push, Uptime Kuma, and helpdesk tickets |

Skyvault never deletes a backup. The only files it removes are its own drill copies in the `drill` folder. So `versions` grows over time. Clean it up by hand in TrueNAS when you need space.

## See It

| Restore a File | Weekly Report |
| --- | --- |
| ![Restore](docs/screenshots/restore.png) | ![Weekly report](docs/screenshots/weekly-report.png) |

| Change the Speed | A Folder Was Renamed |
| --- | --- |
| ![Speed](docs/screenshots/speed.png) | ![Rename Guard](docs/screenshots/moved.png) |

| On a Phone | History |
| --- | --- |
| ![Phone](docs/screenshots/overview-phone-dark.png) | ![History](docs/screenshots/history.png) |

Every screenshot uses made-up demo data.

## How It Uses Shade

- It talks to Shade through [rclone's Shade support](https://rclone.org/shade/), with your API key.
- Only four rclone commands can be built: `version`, `lsf`, `copy` and `check`. Shade is always the source, never the destination. Tests enforce it.
- Shade doesn't share file checksums through rclone. The weekly check goes by name and size. The deep check and the restore drill read the files in full.

## Safety

- Sign-in needs an authenticator code or a passkey. Recovery codes work once each.
- It runs as the TrueNAS apps user (568), with a read-only system, no extra privileges and one published port.
- Keys are sealed with AES-256-GCM. The sealing key sits beside the database in `skyvault-data`, so protect that dataset.
- Alerts and the app log never hold a file, folder or drive name.
- Nothing is sent to Harrison Ward Technology. Error tracking and analytics are off unless you add your own.

Found a security problem? See [SECURITY.md](SECURITY.md).

## More Setup

**Get in from outside the office:** Use [truenas-app-with-tunnel.yaml](truenas-app-with-tunnel.yaml). Set up the Cloudflare Access app first, then fill in **Settings > Cloudflare Access**. Until you do, the tunnel turns everybody away. Phone push alerts need this address.

**Use passkeys:** Browsers only allow them on a real name with a trusted certificate. Save yours as `own-cert.pem` and `own-key.pem` in the `tls` folder of `skyvault-data`, readable by the apps user. Restart the app.

**Update:** Build the new version as in Step 2, change the tag in the app's YAML, then save. Your settings stay.

**Optional settings for the YAML:** `TZ`, `GLITCHTIP_DSN`, `UMAMI_WEBSITE_ID`, `UMAMI_SCRIPT_URL`.

**Forgot the password or lost your phone:** Open the app's shell in TrueNAS, run `skyvault reset-owner`, restart the app, then use the new setup code from the log.

## Where It Stands

Skyvault has backed up real Shade drives to a real TrueNAS since December 2026. It's young, so keep these in mind:

- The automated tests use a stand-in for rclone, not a live Shade account.
- A full restore of a whole drive hasn't been timed. Restore downloads one file at a time. For whole folders, copy from the dataset.
- Cold Footage goes by the last change. It can't tell when somebody last watched a file.

## Work on It

Needs Node 22 or newer.

```sh
npm install
npm test
npm run typecheck
npm run screenshots   # needs Chrome, uses demo data only
```

| Folder | What It Holds |
| --- | --- |
| src | The app: copy engine, checks, alerts, sign-in and API |
| public | The web pages |
| tests | Automated tests and the rclone stand-in |
| scripts | Takes the screenshots |

## License

[MIT](LICENSE). Use it, change it and share it. Keep the credit.

## Credits

- [rclone](https://rclone.org) does the copying.
- [QR Code Generator](https://github.com/kazuhikoarase/qrcode-generator) by Kazuhiko Arase, MIT license.

Skyvault is an independent project. It isn't made or endorsed by Shade, TrueNAS or iXsystems. Their names belong to them.

Built by [Harrison Ward Technology](https://harrisonward.com)
