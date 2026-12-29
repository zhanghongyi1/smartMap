#import <UIKit/UIKit.h>
#import <CoreLocation/CoreLocation.h>

NS_ASSUME_NONNULL_BEGIN

@interface TencentNativeMap : UIView
@property (nonatomic) UIEdgeInsets cameraInsets;
@property (nonatomic, copy, nullable) void (^onReviewPoint)(NSString *pointID);
@property (nonatomic, copy, nullable) void (^onPick)(CLLocationCoordinate2D coordinate);
@property (nonatomic, copy, nullable) void (^onCameraGesture)(void);
@property (nonatomic, copy, nullable) void (^onMapTap)(void);
@property (nonatomic, copy, nullable) void (^onReady)(void);
@property (nonatomic, copy, nullable) void (^onFailure)(NSString *message);
+ (void)revokeConsent;
- (void)configure:(NSString *)key;
- (void)displayRoute:(NSArray<NSDictionary *> *)path trafficColors:(NSArray<UIColor *> *)trafficColors fitRoute:(BOOL)shouldFit;
- (void)displayCameraMarkers:(NSArray<NSDictionary *> *)markers;
- (void)displayGuidanceMarkers:(NSArray<NSDictionary *> *)markers;
- (void)displayFence:(NSArray<NSArray<NSDictionary *> *> *)edges;
- (void)setDrivingView:(BOOL)enabled;
- (void)setTrafficVisible:(BOOL)visible;
- (void)setDarkMap:(BOOL)enabled;
- (void)moveMarker:(CLLocationCoordinate2D)coordinate heading:(double)heading follow:(BOOL)follow;
- (void)hideMarker;
- (void)resumeFollowing;
- (void)fitRoute;
@end

NS_ASSUME_NONNULL_END
