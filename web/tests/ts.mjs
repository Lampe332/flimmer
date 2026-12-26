// Lets node load the app's TypeScript files, whose imports carry no file ending.
import { registerHooks } from 'node:module'

registerHooks({
  resolve(id, context, next) {
    try {
      return next(id, context)
    } catch (e) {
      if (!id.startsWith('.')) throw e
      return next(id + '.ts', context)
    }
  },
})
