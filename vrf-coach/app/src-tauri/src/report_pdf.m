// Cocoa-only paginated WKWebView print bridge; no browser executable or PDF library.
#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>

typedef void (*DCCompletion)(void *, bool);
@interface DCReportPrint : NSObject <WKNavigationDelegate>
@property(nonatomic, strong) WKWebView *webview;
@property(nonatomic, strong) NSWindow *window;
@property(nonatomic, copy) NSString *destination;
@property DCCompletion completion;
@property void *context;
@property BOOL done;
@property(nonatomic, strong) NSPrintOperation *operation;
@end
static NSMutableSet<DCReportPrint *> *sessions;
@implementation DCReportPrint
- (void)finish:(BOOL)ok {
    if (self.done) return;
    self.done = YES;
    [self.webview stopLoading];
    self.webview.navigationDelegate = nil;
    [self.window close];
    self.completion(self.context, ok);
    [sessions removeObject:self];
}
- (void)webView:(WKWebView *)webView didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error { [self finish:NO]; }
- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error { [self finish:NO]; }
- (void)webViewWebContentProcessDidTerminate:(WKWebView *)webView { [self finish:NO]; }
- (void)webView:(WKWebView *)webView decidePolicyForNavigationAction:(WKNavigationAction *)action decisionHandler:(void (^)(WKNavigationActionPolicy))handler {
    handler([action.request.URL.absoluteString isEqualToString:@"about:blank"] ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
}
- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    // didFinish includes the embedded fonts/images. Native print pagination respects
    // CSS page breaks, unlike createPDF's single continuous capture rectangle.
    dispatch_async(dispatch_get_main_queue(), ^{
        if (self.done) return;
        NSPrintInfo *info = [[NSPrintInfo alloc] initWithDictionary:@{
            NSPrintJobDisposition: NSPrintSaveJob,
            NSPrintJobSavingURL: [NSURL fileURLWithPath:self.destination]
        }];
        info.paperSize = NSMakeSize(595.2756, 841.8898);
        info.orientation = NSPaperOrientationPortrait;
        info.topMargin = info.bottomMargin = info.leftMargin = info.rightMargin = 45.3543;
        info.horizontalPagination = NSPrintingPaginationModeFit;
        info.verticalPagination = NSPrintingPaginationModeAutomatic;
        info.verticallyCentered = NO;
        NSPrintOperation *op = [webView printOperationWithPrintInfo:info];
        op.showsPrintPanel = NO;
        op.showsProgressPanel = NO;
        op.canSpawnSeparateThread = YES;
        self.operation = op;
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            @autoreleasepool {
                BOOL ok = NO;
                @try { ok = [op runOperation]; } @catch (NSException *exception) { ok = NO; }
                dispatch_async(dispatch_get_main_queue(), ^{ [self finish:ok]; });
            }
        });
    });
}
@end
void dc_export_pdf(const char *html, const char *path, DCCompletion completion, void *context) {
    NSString *document = [NSString stringWithUTF8String:html];
    NSString *destination = [NSString stringWithUTF8String:path];
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!sessions) sessions = [NSMutableSet new];
        DCReportPrint *session = [DCReportPrint new];
        session.destination = destination;
        session.completion = completion;
        session.context = context;
        WKWebViewConfiguration *config = [WKWebViewConfiguration new];
        config.websiteDataStore = [WKWebsiteDataStore nonPersistentDataStore];
        config.defaultWebpagePreferences.allowsContentJavaScript = NO;
        // Defense in depth: block all loads except embedded data resources.
        [[WKContentRuleListStore defaultStore] compileContentRuleListForIdentifier:@"demo-coach-export-offline-v1" encodedContentRuleList:@"[{\"trigger\":{\"url-filter\":\".*\"},\"action\":{\"type\":\"block\"}},{\"trigger\":{\"url-filter\":\"^data:\"},\"action\":{\"type\":\"ignore-previous-rules\"}}]" completionHandler:^(WKContentRuleList *rules, NSError *error) {
            if (session.done) return;
            if (!rules || error) { [session finish:NO]; return; }
            [config.userContentController addContentRuleList:rules];
            session.webview = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 760, 1000) configuration:config];
            session.window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 760, 1000) styleMask:NSWindowStyleMaskBorderless backing:NSBackingStoreBuffered defer:NO];
            session.window.releasedWhenClosed = NO;
            session.window.contentView = session.webview;
            session.webview.navigationDelegate = session;
            [session.webview loadHTMLString:document baseURL:nil];
        }];
        [sessions addObject:session];
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 60 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{ if (!session.operation) [session finish:NO]; });
    });
}
#ifdef DC_PDF_CLI
static BOOL complete = NO;
static BOOL success = NO;
static void completed(void *context, bool ok) { success = ok; complete = YES; }
int main(int argc, const char **argv) {
    @autoreleasepool {
        if (argc != 3) return 2;
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
        NSString *html = [NSString stringWithContentsOfFile:[NSString stringWithUTF8String:argv[1]] encoding:NSUTF8StringEncoding error:nil];
        if (!html) return 2;
        dc_export_pdf(html.UTF8String, argv[2], completed, NULL);
        NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:65];
        while (!complete && [deadline timeIntervalSinceNow] > 0) { [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.02]]; }
        if (!success) return 1;
        CGPDFDocumentRef pdf = CGPDFDocumentCreateWithURL((__bridge CFURLRef)[NSURL fileURLWithPath:[NSString stringWithUTF8String:argv[2]]]);
        if (!pdf) return 1;
        printf("pages=%zu\n", CGPDFDocumentGetNumberOfPages(pdf));
        CGPDFDocumentRelease(pdf);
        return 0;
    }
}
#endif
