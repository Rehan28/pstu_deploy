import mongoose from 'mongoose';

const connectDB = async () => {
    const uri = process.env.MONGO_URI?.trim();
    if (!uri) {
        throw new Error('MONGO_URI is required. Set it in the deployment environment or backend/.env.');
    }
    try {
        await mongoose.connect(uri);
        console.log('MongoDB connected');
    } catch (error) {
        // Driver messages can contain the connection URI and its credentials,
        // so log only the error type and code: they tell a wrong password
        // (MongoServerError / AuthenticationFailed) from a blocked network
        // (MongoServerSelectionError) without exposing secrets.
        const detail = [error?.name, error?.codeName, error?.code, error?.reason?.type]
            .filter(Boolean)
            .join(' / ');
        throw new Error(`MongoDB connection failed (${detail || 'unknown error'}). Check MONGO_URI, database credentials, and network access.`);
    }
};

export default connectDB;
