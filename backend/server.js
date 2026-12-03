import mongoose from 'mongoose'
import app from './src/app.js'
import { config } from './src/config/config.js'
import connectToDb from './src/config/database.js'
import { startAutomaticEscalationWorker } from './src/workers/automatic-escalation.worker.js'

const PORT = config.PORT || 8000
let server
let escalationWorker

const startServer = async () => {
    server = app.listen(PORT, () => {
        console.log(`server is running on port ${PORT}`)
    })

    await connectToDb()
    escalationWorker = startAutomaticEscalationWorker()
}

const shutdown = async (signal) => {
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
}

process.once('SIGTERM', () => {
    void shutdown('SIGTERM')
})
process.once('SIGINT', () => {
    void shutdown('SIGINT')
})

startServer()