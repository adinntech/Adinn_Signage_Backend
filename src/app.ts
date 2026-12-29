import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import morgan from 'morgan';
import { env } from './config/env';
import { errorHandler, notFoundHandler } from './common/http';
import { authRouter } from './modules/auth/auth.routes';
import { clientRouter } from './modules/clients/client.routes';
import { zohoRouter } from './modules/zoho/zoho.routes';
import { projectRouter } from './modules/projects/project.routes';
import { communicationRouter } from './modules/communications/communication.routes';
import { userRouter } from './modules/users/user.routes';
import { siteRouter } from './modules/sites/site.routes';
import { boardRouter } from './modules/boards/boardOption.routes';
import { costRouter } from './modules/costing/costing.routes';
import { inhouseApprovalRouter } from './modules/inhouse-approval/inhouseApproval.routes';
import { suspenseRouter } from './modules/suspense/suspense.routes';
import { inhouseAllowanceRouter } from './modules/inhouse-allowance/inhouseAllowance.routes';
import { recceBillRouter } from './modules/recce-bills/recceBill.routes';
import { recceReturnRouter } from './modules/recce-returns/recceReturn.routes';
import { travelRouter } from './modules/travel/travel.routes';
import { shopContactRouter } from './modules/shop-contact/shopContact.routes';
import { shopRefusalRouter } from './modules/shop-refusal/shopRefusal.routes';
import { projectLifecycleRouter } from './modules/project-lifecycle/lifecycle.routes';
import { expenseRouter } from './modules/expenses/expense.routes';
import { recceCostRouter } from './modules/recce-cost/recceCost.routes';
import { vendorRouter } from './modules/vendors/vendor.routes';
import { bankScanRouter } from './modules/bank/bankScan.routes';
import { vendorJobsRouter } from './modules/vendor-jobs/vendorJobs.routes';
import { bomLinkRouter } from './modules/bom-link/bomLink.routes';
import { recceFieldRouter, recceReviewRouter } from './modules/recce-review/recceReview.routes';
import { requestLog } from './common/requestLog';
import { allocationRouter } from './modules/allocation/allocation.routes';
import { notificationRouter } from './modules/notifications/notification.routes';
import { fileRouter } from './modules/files/file.routes';
import { salesRouter } from './modules/sales/sales.routes';
import { templateRouter } from './modules/templates/template.routes';
import { mailSettingsRouter } from './modules/mailSettings/mailSettings.routes';
import { catalogRouter } from './modules/catalog/catalog.routes';
import { mailRepliesRouter } from './modules/mailReplies/mailReplies.routes';
import { replyLabRouter } from './modules/mailReplies/replyLab.routes';
import { mailContactRouter } from './modules/mailContacts/mailContact.routes';
import { rateItemRouter } from './modules/ratecards/rateItem.routes';
import { rateCardCreationRouter } from './modules/ratecards/rateCardCreation.routes';
import { mastersRouter } from './modules/masters/masters.routes';
import { journeyRouter } from './modules/journey/journey.routes';
import { connectRouter } from './modules/connect/connect.routes';
import { workspaceRouter } from './modules/workspace/workspace.routes';

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(helmet());
  const isLocalhostOrigin = (origin: string) => /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  app.use(
    cors({
      credentials: true,
      origin: (origin, cb) =>
        cb(
          null,
          !origin ||
            env.corsOrigins.includes(origin) ||
            (!env.isProd && isLocalhostOrigin(origin)),
        ),
    }),
  );
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());
  if (env.NODE_ENV !== 'test') app.use(morgan('tiny'));

  app.get('/api/v1/health', (_req, res) => res.json({ success: true, data: { status: 'ok' } }));
  app.use('/api/v1/auth', authRouter);
  app.use('/api/v1/clients', clientRouter);
  app.use('/api/v1/zoho', zohoRouter);
  app.use('/api/v1/projects', projectRouter);
  app.use('/api/v1/communications', communicationRouter);
  app.use('/api/v1/users', userRouter);
  app.use('/api/v1/notifications', notificationRouter);
  app.use('/api/v1/sales', salesRouter);
  app.use('/api/v1/email-templates', templateRouter);
  app.use('/api/v1/mail-replies', mailRepliesRouter);
  app.use('/api/v1/mail-settings/reply-lab', replyLabRouter);
  app.use('/api/v1/mail-settings', mailSettingsRouter);
  app.use('/api/v1/catalog', catalogRouter);
  app.use('/api/v1/mail-contacts', mailContactRouter);
  app.use('/api/v1/rate-items', rateItemRouter);
  app.use('/api/v1/rate-card-creation', rateCardCreationRouter);
  app.use('/api/v1/masters', mastersRouter);
  app.use('/api/v1/journey', journeyRouter);
  app.use('/api/v1/connect', connectRouter);
  app.use('/api/v1/workspace', workspaceRouter);
  app.use('/api/v1', siteRouter);
  app.use('/api/v1', boardRouter);
  app.use('/api/v1', costRouter);
  app.use('/api/v1', inhouseApprovalRouter);
  app.use('/api/v1', suspenseRouter);
  app.use('/api/v1', inhouseAllowanceRouter);
  app.use('/api/v1', bankScanRouter);
  app.use('/api/v1', recceBillRouter);
  app.use('/api/v1', recceReturnRouter);
  app.use('/api/v1', travelRouter);
  app.use('/api/v1', shopContactRouter);
  app.use('/api/v1', shopRefusalRouter);
  app.use('/api/v1', projectLifecycleRouter);
  app.use('/api/v1', expenseRouter);
  app.use('/api/v1', recceCostRouter);
  app.use('/api/v1/vendors', vendorRouter);
  app.use('/api/v1/vendor', vendorJobsRouter);
  app.use('/api/v1/recce', requestLog('recce'), recceFieldRouter);
  app.use('/api/v1/bom-link', bomLinkRouter);
  app.use('/api/v1/recce-review', requestLog('recce-review'), recceReviewRouter);
  app.use('/api/v1', allocationRouter);
  app.use('/api/v1', fileRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}


