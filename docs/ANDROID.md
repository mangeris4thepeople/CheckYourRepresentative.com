# Android app (Trusted Web Activity)

The Android app is the live site, wrapped as a Trusted Web Activity (TWA).
There is no second codebase: the site is a compliant PWA (manifest, icons,
service worker, offline page, all in `public/`), and the app in
`twa/twa-manifest.json` opens it full screen. Every site deploy updates the
app instantly, because the app IS the site.

## One-time setup on your machine

Bubblewrap needs a JDK and the Android SDK; it offers to download both on
first run. Node 18+ required.

```
npm install -g @bubblewrap/cli
cd twa
bubblewrap init --manifest https://www.checkyourrepresentative.com/manifest.webmanifest
```

Init reads the live web manifest and this folder's `twa-manifest.json`.

**Host must be www.** The apex checkyourrepresentative.com 308 redirects to
www.checkyourrepresentative.com, and Digital Asset Links does not follow
redirects. Every URL in `twa-manifest.json` uses the www host for that
reason; an apex host means the app never goes full screen.
Accept the defaults it prefills from those files (package id
`com.checkyourrepresentative.app`, name, colors).

## The upload keystore: read this twice

`bubblewrap init` offers to create a signing key. Create it at
`twa/android.keystore` with alias `upload`, or make one yourself:

```
keytool -genkeypair -v -keystore android.keystore -alias upload \
  -keyalg RSA -keysize 2048 -validity 10000
```

Rules that protect the app listing:

1. The keystore file and its two passwords are NEVER committed to this
   repository. `twa/android.keystore` is gitignored.
2. Back the file and passwords up in at least two places that are not this
   computer (a password manager plus an offline copy).
3. With Play App Signing (next section), Google holds the key that signs
   what users install, and this keystore is only the upload key. A lost
   upload key can be reset through Play Console support. Without Play App
   Signing, losing this file means losing the ability to ever update the
   app. Enroll in Play App Signing; it is the default for new apps.

## Play App Signing and assetlinks

`public/.well-known/assetlinks.json` already lists the SHA-256 of the
upload key (alias `upload`, created Dec 4, 2026), so a locally installed
test APK signed with that key runs full screen.

1. Build and upload the first AAB (below). Play Console enrolls the app in
   Play App Signing automatically for new apps.
2. In Play Console open Setup, App signing, and copy the SHA-256 fingerprint
   of the APP SIGNING key certificate (not the upload key).
3. ADD that fingerprint as a second entry in the
   `sha256_cert_fingerprints` array of `public/.well-known/assetlinks.json`
   (keep the upload key entry), commit, push. Vercel serves the file at
   https://www.checkyourrepresentative.com/.well-known/assetlinks.json with
   content type application/json. Confirm it returns 200 with no redirect.
4. Digital Asset Links is what removes the browser chrome. Until a
   fingerprint matches the installed app's signer, the app opens with a URL
   bar; after it matches, it runs full screen. Verify with:
   https://developers.google.com/digital-asset-links/tools/generator

## Building the release artifact

```
cd twa
bubblewrap build
```

**Target API level check (Play requirement):** always build with the LATEST
`@bubblewrap/cli` (`npm install -g @bubblewrap/cli`) and, after the first
build, confirm the generated `targetSdkVersion` is at least **35** (Android
15) - Google rejects new apps below that, and the requirement ratchets up
roughly every August (API 36 expected required for new submissions after
Aug 31, 2026). If bubblewrap generated a lower target, update the CLI and
rebuild before uploading.

If `bubblewrap build` stops with "stderr maxBuffer length exceeded", the
Gradle project is already generated; build it directly instead:

```
./gradlew bundleRelease assembleRelease
```

then sign the bundle with `jarsigner` and the APK with `zipalign` plus
`apksigner` (build-tools 36.1.0 or later), using the same upload key.

Outputs `app-release-bundle.aab` (upload this to Play) and an
`app-release-signed.apk` for local emulator testing:

```
bubblewrap install
```

On the emulator confirm: full screen with no URL bar (proves assetlinks),
navy splash screen with the seal, airplane mode shows the branded offline
page, the magic link sign in completes inside the app, and external links
(CourtListener, USASpending) open properly.

## Versioning

Each Play upload needs a higher `appVersionCode` in `twa-manifest.json`.
Bump it, rerun `bubblewrap build`, upload the new AAB. The web content
itself needs no version bump; it updates with every site deploy.
