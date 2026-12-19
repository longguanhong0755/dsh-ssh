#!/usr/bin/env node
// node bin/uninstall.mjs [--profile <name>] [--recover] [--allow-weak-durability]
//   --profile               profile to change (default: desktop)
//   --recover               only finish or roll back the last interrupted uninstall
//   --allow-weak-durability continue under Node's permission model, which disables fsync
//                           (weaker power-loss durability; without it the installer
//                           refuses before writing any file)
// Never contacts remote services.
import { setup } from './setup.mjs'

setup('uninstall')
