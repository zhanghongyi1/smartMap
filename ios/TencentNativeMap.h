#import <UIKit/UIKit.h>
#import <CoreLocation/CoreLocation.h>

NS_ASSUME_NONNULL_BEGIN

@interface TencentNativeMap : UIView
@property (nonatomic, copy, nullable) void (^onReady)(void);
@property (nonatomic, copy, nullable) void (^onFailure)(void);
+ (void)revokeConsent;
- (void)configure:(NSString *)key;
- (void)displayRoute:(NSArray<NSDictionary *> *)path reviewPoints:(NSArray<NSDictionary *> *)points;
- (void)displayFence:(NSArray<NSArray<NSDictionary *> *> *)edges;
- (void)setDrivingView:(BOOL)enabled;
- (void)setTrafficVisible:(BOOL)visible;
- (void)moveMarker:(CLLocationCoordinate2D)coordinate heading:(double)heading follow:(BOOL)follow;
- (void)hideMarker;
- (void)resumeFollowing;
- (void)fitRoute;
@end

NS_ASSUME_NONNULL_END
