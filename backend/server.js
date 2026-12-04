import mongoose from 'mongoose'
import app from './src/app.js'
import { config } from './src/config/config.js'
import connectToDb from './src/config/database.js'
import { startAutomaticEscalationWorker } from './src/workers/automatic-escalation.worker.js'

const PORT = config.PORT || 8000
let server
let escalationWorker
let shuttingDown = false
let shutdownPromise = null

const startServer = async () => {
    server = app.listen(PORT, () => {
        console.log(`server is running on port ${PORT}`)
    })

    await connectToDb()

    if (shuttingDown) {
        return
    }

    if (mongoose.connection.readyState !== 1) {
        console.error('[EscalationWorker] Skipping worker startup because MongoDB is not connected.')
        return
    }

    try {
        const startedWorker = await startAutomaticEscalationWorker()
        if (shuttingDown) {
            await startedWorker?.stop?.()
            return
        }
        escalationWorker = startedWorker
    } catch (error) {
        console.error('[EscalationWorker] Automatic escalation worker startup aborted safely:', error)
        escalationWorker = null
    }
}

const shutdown = (signal) => {
    if (shutdownPromise) {
        return shutdownPromise
    }

    shuttingDown = true
    shutdownPromise = (async () => {
        console.log(`Received ${signal}, shutting down gracefully...`)
        if (escalationWorker) {
            await escalationWorker.stop()
        }
        if (server) {
            await new Promise((resolve) => server.close(resolve))
        }
        if (mongoose.connection.readyState !== 0) {
            await mongoose.connection.close()
        }
        process.exit(0)
    })()

    return shutdownPromise
}

process.once('SIGTERM', () => {
    void shutdown('SIGTERM')
})
process.once('SIGINT', () => {
    void shutdown('SIGINT')
})

startServer()