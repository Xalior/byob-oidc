import { users, confirmation_codes } from "../schema.ts";
import { getDb } from "../db.ts";
import { eq, and, gte } from "drizzle-orm";
import { debugAuth } from "../debug.ts";
import { Request, Response, NextFunction, Application } from 'express';

export default (app: Application): void => {
    app.get('/confirm', async (req: Request, res: Response, next: NextFunction) => {
        try {
            const age_limit = new Date(Date.now() - (60*30));
            const query_string = req.url.replace(/^\/confirm\?/, '');

            debugAuth("query_string:", query_string);
            // Search for a confirmation code that matches the raw query string
            const confirmation_code = await getDb().select()
            .from(confirmation_codes)
            .where(
                eq(confirmation_codes.confirmation_code, query_string)
            )
            .limit(1);

            debugAuth("confirmation_code:", confirmation_code);

            // If we found it, mark the user as confirmed, and redir to login
            if(confirmation_code.length) {
                if(confirmation_code[0].used > 0) {
                    req.flash('info', "This account has already been activated once!");

                    return res.redirect('/login');
                }

                // Check for expired codes here, and handle accordingly
                //                     gte(confirmation_codes.created_at, age_limit)
                // removed from above query, so we can handle error messages instead

                await getDb().update(users).set({
                    verified: 1,
                    confirmed_at: new Date(Date.now()),
                    login_attempts: 0,
                    // @ts-ignore
                }).where(eq(users.id, confirmation_code[0].user_id));

                await getDb().update(confirmation_codes).set({
                    used: 1,
                })
                .where(
                    eq(confirmation_codes.confirmation_code, query_string)
                );

                req.flash('success', 'Account confirmed - please login to continue');

                const interactionUid = req.session.__interaction_uid;
                if (interactionUid) {
                    delete req.session.__interaction_uid;
                    return res.redirect(`/interaction/${interactionUid}`);
                }

                return res.redirect("/login");
            }

            // SHush now, no need to tell them anything...
            return res.render('confirm');
        } catch (err) {
            next(err);
        }
    });
};