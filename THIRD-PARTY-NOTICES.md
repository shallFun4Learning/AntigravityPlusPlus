# Third-party notices

## Antigravity-Native-ZH

Source: https://github.com/jchen0102/Antigravity-Native-ZH

The optional official localization workflow was initially evaluated against
this MIT-licensed project's version-profile and local CDP response-validation
approach. The current implementation follows the user-level storage workflow
used by AGY Context Dashboard instead. The official Chinese resources remain
inside the user's signed Antigravity.app. Antigravity++ does not bundle its
language JSON, patch the application archive, or copy source files from this
project.

The referenced project is distributed under the MIT License.

## EasyAntigravity

Source: https://github.com/DSDS-CMHL/EasyAntigravity

The project was originally developed from EasyAntigravity Lite. The original
MIT copyright notice, Copyright (c) 2026 Astwarp, is retained in [LICENSE](LICENSE).

The long-conversation performance fixes reference EasyAntigravity Lite v4.0.7,
including ddsy2001's contributions in commits
[`3a0695d`](https://github.com/DSDS-CMHL/EasyAntigravity/commit/3a0695d),
[`7bb0411`](https://github.com/DSDS-CMHL/EasyAntigravity/commit/7bb0411), and
[`884b69d`](https://github.com/DSDS-CMHL/EasyAntigravity/commit/884b69d).
The CDP port selection follows the corresponding release change in
[`1e14bd8`](https://github.com/DSDS-CMHL/EasyAntigravity/commit/1e14bd8).
The adapted portions cover read-only context fallback, CSRF-token redaction
classification, CDP port selection, and Antigravity 2.36 settings
translations. Antigravity++ retains its own release workflow, launcher UI,
account features, and compatibility layers.

## Antigrative Dashboard / AG Pulse

Source: https://github.com/ATtacK030130/antigrative-dashboard

Reference commit: 899a7984edbd43cc7a366a67936e80d30c2050cd

Process/socket parsing and local composer geometry checks in
`adapters/desktop/language-service-discovery.js` and `features/context-widget.js`
are adapted from this project. Antigravity++ does not bundle its installer, SDK or plugin runtime.

The desktop context ring follows the post-compaction refresh behavior from
[v0.9.27](https://github.com/ATtacK030130/antigrative-dashboard/releases/tag/v0.9.27)
and the checkpoint handling from
[v0.9.29](https://github.com/ATtacK030130/antigrative-dashboard/releases/tag/v0.9.29).
Both ring detail cards follow the conversation pane bounds described in
[v0.9.30](https://github.com/ATtacK030130/antigrative-dashboard/releases/tag/v0.9.30)
when the desktop browser side panel is open.
The desktop menu labels and dynamic UI translations adapt
[AGY Context Dashboard #339](https://github.com/wycocoyu/agy-context-dashboard/pull/339).

The optional official locale switch follows the user-level storage workflow in
[`compat/host-native-i18n.mjs`](https://github.com/wycocoyu/agy-context-dashboard/blob/main/compat/host-native-i18n.mjs),
adapted to Antigravity++'s settings, backup, and fail-closed requirements.

Language-service discovery for Antigravity Desktop 2.34 references the daemon
descriptor format documented by the [AGY Context Dashboard community fork](https://github.com/wycocoyu/agy-context-dashboard/releases/tag/v0.9.6).
The IDE `agy --hub` process matching and macOS Electron-bundle discovery also
reference that fork's compatibility work in
[`3c68e60`](https://github.com/wycocoyu/agy-context-dashboard/commit/3c68e60),
adapted to Antigravity++'s existing current-user, IDE-lineage, and live-port checks.

MIT License

Copyright (c) 2026 AG Pulse contributors
Copyright (c) 2026 Antigravity Dashboard contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Antigravity-Manager

Source: https://github.com/lbjlaq/Antigravity-Manager

The multi-account feature design and client-credential compatibility research
in AntigravityPlusPlus reference this project. The account store, switch
workflow, credential adapter, and launcher UI were independently implemented
for AntigravityPlusPlus and do not bundle source files or assets from
Antigravity-Manager. The `am-v0.0.2` `state.vscdb` authentication-state
compatibility behavior is referenced only for the host format update. The Hub
fallback credential path is documented by upstream commit
[`c38dfce`](https://github.com/lbjlaq/Antigravity-Manager/commit/c38dfce);
Antigravity++ implements target-scoped handling in its own credential adapter
without copying that implementation.

The Antigravity 2.40 compatibility changes described in
[am-v0.0.16](https://github.com/lbjlaq/Antigravity-Manager/releases/tag/am-v0.0.16)
and [am-v0.0.18](https://github.com/lbjlaq/Antigravity-Manager/releases/tag/am-v0.0.18)
motivated an independent check of the signed-in account after restart.

The upstream Antigravity-Manager project is distributed under the
[CC BY-NC-SA 4.0 License](https://github.com/lbjlaq/Antigravity-Manager/blob/main/LICENSE).
That license applies to the upstream project and any upstream material that
is separately retained; it does not change the MIT license of independently
written AntigravityPlusPlus code.
