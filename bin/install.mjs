#!/usr/bin/env node
// node bin/install.mjs [--profile <name>] [--package <path>] [--recover] [--allow-weak-durability]
//   --profile               profile to change (default: desktop)
//   --package               plugin directory to install (default: the parent of bin/)
//   --recover               only finish or roll back the last interrupted install
//   --allow-weak-durability continue under Node's permission model, which disables fsync
//                           (weaker power-loss durability; without it the installer
//                           refuses before writing any file)
import { setup } from './setup.mjs'

setup('install')
